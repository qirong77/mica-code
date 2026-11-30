import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { REMOTE_LIMITS } from '@packages/mica-sync/index.js';
import { createRemoteExecution, digest, readRecord, saveRecord, validId, workspaceActions } from './remote-conversations.js';
import { listWorkspaceSessions } from './remote-history.js';
import { createPeerLink } from './remote-link.js';
import { deriveWorkspaceKeys } from '@packages/mica-sync/remote.js';

const RETRY_MS = 3_000;
const REFRESH_MS = 15_000;
const messageOf = (error) => error?.message || String(error);

const validPeer = (id, self) => validId(id) && id !== self && !(id in Object.prototype);

function workspaceDirectory({ dataDirectory, serverUrl, accountId, machineId }) {
  // The retired pairing protocol stored pending actions under workspaces/.
  return join(dataDirectory, 'connected-workspaces', digest(serverUrl, accountId, machineId));
}

function loadIndex(directory) {
  return readRecord(join(directory, 'recent.json'), { recent: {}, catalogs: {}, names: {} });
}

function knownDevices(index) {
  const names = new Map(Object.entries(index.names ?? {}));
  for (const row of Object.values(index.recent)) {
    if (!names.has(row.deviceId)) names.set(row.deviceId, row.deviceName || row.deviceId);
  }
  for (const deviceId of Object.keys(index.catalogs)) {
    if (!names.has(deviceId)) names.set(deviceId, deviceId);
  }
  return Array.from(names, ([deviceId, name]) => ({ deviceId, name }));
}

function recentRows(index) {
  const rows = Object.values(index.recent);
  const known = new Set(rows.map((r) => `${r.deviceId}:${r.sessionId}:${r.cwd}`));
  const reportedDirectories = new Map();
  for (const peer of knownDevices(index)) {
    for (const row of index.catalogs[peer.deviceId]?.sessions ?? []) {
      const sessionKey = `${peer.deviceId}:${row.sessionId}`;
      reportedDirectories.set(sessionKey, row.cwd);
      if (known.has(`${sessionKey}:${row.cwd}`)) continue;
      rows.push({
        conversationId: digest(peer.deviceId, row.sessionId, row.cwd),
        deviceId: peer.deviceId,
        deviceName: peer.name,
        cwd: row.cwd,
        title: row.title,
        sessionId: row.sessionId,
        updatedAt: row.updatedAt,
      });
    }
  }
  return rows
    .filter((row) => {
      const current = reportedDirectories.get(`${row.deviceId}:${row.sessionId}`);
      return current === undefined || current === row.cwd;
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function deviceView(index, online, error) {
  const devices = knownDevices(index).map(({ deviceId, name }) => ({
    deviceId, name, online: online.has(deviceId), workspaces: index.catalogs[deviceId]?.workspaces ?? [],
  })).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return { devices, recent: recentRows(index), error };
}

function metadata(state) {
  const { conversationId, deviceId, deviceName, cwd, title, sessionId, updatedAt } = state;
  return { conversationId, deviceId, deviceName, cwd, title, sessionId, updatedAt };
}

function view(chat) {
  const { state } = chat;
  const pending = state.turn?.status === 'running' ? state.turn.requestId : null;
  const operation = state.actionOutbox
    ? { ...state.actionOutbox, status: 'waiting' }
    : state.actionFailure || state.operation || null;
  const events = state.outbox
    ? [
        ...state.events,
        {
          seq: `${state.outbox.requestId}:user`,
          payload: { kind: 'turn.local', requestId: state.outbox.requestId, text: state.outbox.text },
        },
      ]
    : state.events;
  return {
    ...metadata(state),
    pending,
    events,
    ask: chat.ask,
    actions: chat.actions,
    maintenance: chat.ready ? chat.maintenance : null,
    operation,
    error: chat.error,
    peerOnline: chat.channel.online,
    ready: chat.ready && chat.channel.online,
    awaitingConfirmation: Boolean(state.outbox),
    unconfirmedRequestId: state.outbox?.requestId ?? null,
    stopRequested: state.outbox?.stopRequested === true,
  };
}

export function offlineDevices(identity, error) {
  return identity ? deviceView(loadIndex(workspaceDirectory(identity)), new Set(), error) : { devices: [], recent: [], error };
}

export function offlineConversation(identity, { deviceId, conversationId, cwd }, error) {
  if (!identity || !validId(conversationId)) throw new Error(error);
  const directory = workspaceDirectory(identity);
  const index = loadIndex(directory);
  const meta = Object.hasOwn(index.recent, conversationId) ? index.recent[conversationId]
    : recentRows(index).find((row) => row.conversationId === conversationId);
  if (!meta || meta.deviceId !== deviceId || meta.cwd !== cwd) throw new Error('会话绑定的机器或目录不匹配');
  const state = readRecord(join(directory, 'conversations', `${conversationId}.json`), { ...meta, events: [] });
  if (state.deviceId !== deviceId || state.cwd !== cwd || state.conversationId !== conversationId)
    throw new Error('会话绑定的机器或目录不匹配');
  return view({ state, channel: { online: false }, ask: null, actions: [], ready: false, error });
}

/** One instance per local identity and sync account. Project paths are opaque on the controller. */
export function createRemoteWorkspaces({
  dataDirectory,
  accountId,
  encryptionKey,
  verifyPassword,
  isCurrent = () => true,
  serverUrl,
  machineId,
  name,
  client,
  workspaces,
  executable,
  hostPool,
  history,
  availableActions,
  listSessions = listWorkspaceSessions,
}) {
  const directory = workspaceDirectory({ dataDirectory, serverUrl, accountId, machineId });
  // 名字可以给函数：昵称改了就换显示名，不必重建整个工作区服务。
  const machineName = typeof name === 'function' ? name : () => name;
  const indexFile = join(directory, 'recent.json');
  const release = acquireProcessLock(join(directory, 'launcher'));
  if (!release) throw new Error('另一 Mica 实例正在管理这台机器的远程工作区');
  let index;
  try {
    index = loadIndex(directory);
  } catch (error) {
    release();
    throw error;
  }
  const stop = new AbortController();
  const links = new Map();
  const watching = new Map();
  const catalogs = new Map();
  const controllers = new Map();
  const registrationId = randomUUID();
  let registeredAt = -Infinity;
  let registration = null;
  let attemptedRegistration = false;
  let listRequest = null;

  const execution = createRemoteExecution({
    directory,
    machineId,
    hostPool,
    executable,
    history,
    availableActions,
    // 目录白名单已经没有了：已建立通道的控制端、未被撤销的连接、绝对路径就当已授权；
    // 目录存在与否仍由 host 侧的 resolveHostCwd / stat 负责。
    authorized: (peerId, cwd) =>
      !stop.signal.aborted &&
      isCurrent() &&
      controllers.has(peerId) &&
      typeof cwd === 'string' &&
      isAbsolute(cwd),
  });

  function assertActive() {
    stop.signal.throwIfAborted();
    if (!isCurrent()) throw new Error('工作区连接设置已变更');
  }

  function register(force = false) {
    assertActive();
    if (!force && Date.now() - registeredAt < REFRESH_MS) return;
    registration ??= (async () => {
      // The password-mode check must succeed before publishing this machine to a relay.
      await verifyPassword(stop.signal);
      assertActive();
      attemptedRegistration = true;
      const record = await client.registerDevice(
        { machineId, name: machineName(), platform: process.platform, registrationId },
        stop.signal,
      );
      assertActive();
      if (record?.deviceId !== machineId) throw new Error('服务未确认本机工作区连接');
      registeredAt = Date.now();
    })().catch((error) => {
      registeredAt = -Infinity;
      controllers.clear();
      execution.maintain();
      throw error;
    }).finally(() => { registration = null; });
    return registration;
  }

  function link(peerId, role) {
    if (!validPeer(peerId, machineId)) throw new Error('请选择另一台电脑');
    const key = `${role}:${peerId}`;
    if (!links.has(key)) {
      links.set(
        key,
        createPeerLink({
          directory,
          client,
          machineId,
          peerId,
          role,
          signal: stop.signal,
          assertActive,
          keys: deriveWorkspaceKeys(encryptionKey, accountId, role === 'device' ? machineId : peerId, role === 'device' ? peerId : machineId),
          receive: (payload) => (role === 'device' ? serve(peerId, payload) : accept(peerId, payload)),
        }),
      );
    }
    return links.get(key);
  }

  async function serve(peerId, payload) {
    const outbound = link(peerId, 'device');
    if (payload.kind === 'workspaces.get') {
      if (!validId(payload.queryId)) return;
      const dirs = workspaces();
      const catalog = { kind: 'workspaces.list', queryId: payload.queryId, workspaces: dirs, sessions: [] };
      let bytes = Buffer.byteLength(JSON.stringify(catalog));
      for (const row of await listSessions({ machineId, workspaces: dirs })) {
        if (!dirs.includes(row.cwd) || !validId(row.sessionId)) continue;
        const summary = {
          sessionId: row.sessionId,
          title: String(row.title || row.sessionId).slice(0, 120),
          cwd: row.cwd,
          updatedAt: row.updatedAt,
        };
        bytes += Buffer.byteLength(JSON.stringify(summary)) + 1;
        if (bytes > REMOTE_LIMITS.maxFrameBytes) break;
        catalog.sessions.push(summary);
      }
      assertActive();
      if (dirs.some((cwd) => !workspaces().includes(cwd))) return;
      await outbound.send(catalog);
      return;
    }
    if (!validId(payload.conversationId) || !validId(payload.syncId)) return;
    try {
      await execution.receive(peerId, payload);
    } catch (error) {
      await outbound.send({
        kind: 'conversation.error',
        conversationId: payload.conversationId,
        cwd: payload.cwd,
        syncId: payload.syncId,
        message: messageOf(error).slice(0, 1000),
        ...(payload.kind === 'turn.start' ? { rejectedRequestId: payload.requestId } : {}),
        ...(payload.kind === 'action.run' ? { rejectedActionId: payload.requestId } : {}),
      });
    }
  }

  async function tick() {
    execution.maintain();
    await register();
    let channels;
    try {
      channels = await client.listChannels(machineId, stop.signal);
    } catch (error) {
      if (error?.status !== 404) throw error;
      await register(true);
      channels = await client.listChannels(machineId, stop.signal);
    }
    assertActive();
    const incoming = channels.filter((row) => row.deviceId === machineId && validPeer(row.controllerId, machineId) && row.peerOnline);
    const current = new Map(incoming.map((row) => [row.controllerId, row.channelId]));
    for (const [peerId, channelId] of controllers) {
      if (current.get(peerId) === channelId) continue;
      controllers.delete(peerId);
      links.get(`device:${peerId}`)?.attach(null, 0, false);
      links.delete(`device:${peerId}`);
    }
    execution.maintain();
    const matched = await Promise.allSettled(incoming.map(async (row) => {
      controllers.set(row.controllerId, row.channelId);
      const channel = link(row.controllerId, 'device');
      channel.attach(row.channelId, row.cursor, true);
      await execution.flush(row.controllerId, channel.send);
      await channel.poll(800);
      await execution.flush(row.controllerId, channel.send);
    }));
    for (const result of matched) if (result.status === 'rejected') throw result.reason;
  }

  function persist(chat) {
    saveRecord(chat.file, chat.state);
    const meta = metadata(chat.state);
    if (JSON.stringify(index.recent[meta.conversationId]) === JSON.stringify(meta)) return;
    index.recent[meta.conversationId] = meta;
    saveRecord(indexFile, index);
  }

  function watch(meta) {
    const id = meta.conversationId;
    if (watching.has(id)) return watching.get(id);
    if (!validId(id)) throw new Error('会话标识无效');
    const file = join(directory, 'conversations', `${id}.json`);
    const state = readRecord(file, null) ?? { ...meta, turn: null, events: [], outbox: null, sentRequests: [] };
    if (state.conversationId !== id || state.deviceId !== meta.deviceId || state.cwd !== meta.cwd)
      throw new Error('会话绑定的机器或目录不匹配');
    const chat = {
      file,
      state,
      ask: null,
      actions: [],
      maintenance: null,
      error: '',
      ready: false,
      syncId: '',
      syncedAt: 0,
      requestedAt: 0,
      sentAt: 0,
      generation: -1,
      channel: link(meta.deviceId, 'controller'),
    };
    watching.set(id, chat);
    return chat;
  }

  function target(chat) {
    const { conversationId, cwd } = chat.state;
    return { conversationId, cwd, syncId: chat.syncId };
  }

  async function submitOutbox(chat) {
    const { outbox, actionOutbox } = chat.state;
    if ((!outbox && !actionOutbox) || !chat.ready || !chat.channel.online) return;
    chat.retryConfirmed = false;
    chat.sentAt = Date.now();
    try {
      let payload;
      if (actionOutbox) payload = { kind: 'action.run', ...actionOutbox };
      else if (outbox.stopRequested) payload = { kind: 'turn.cancel', requestId: outbox.requestId, number: outbox.number };
      else payload = { kind: 'turn.start', ...outbox };
      await chat.channel.send({ ...target(chat), ...payload });
    } catch (error) {
      // The response might have been lost after delivery. Keep the same number and request ID.
      chat.error = messageOf(error);
      chat.ready = false;
    }
  }

  function accept(peerId, payload) {
    if (payload.kind === 'workspaces.list') {
      if (
        catalogs.get(peerId)?.queryId !== payload.queryId ||
        !Array.isArray(payload.workspaces) ||
        !Array.isArray(payload.sessions)
      )
        return;
      const catalog = { workspaces: payload.workspaces, sessions: payload.sessions };
      if (JSON.stringify(index.catalogs[peerId]) !== JSON.stringify(catalog)) {
        index.catalogs[peerId] = catalog;
        saveRecord(indexFile, index);
      }
      catalogs.get(peerId).received = true;
      return;
    }
    const chat = watching.get(payload.conversationId);
    if (!chat || chat.state.deviceId !== peerId || chat.state.cwd !== payload.cwd || chat.syncId !== payload.syncId)
      return;
    if (payload.kind === 'conversation.error') {
      if (payload.rejectedActionId) {
        const outbox = chat.state.actionOutbox;
        if (outbox?.requestId === payload.rejectedActionId) {
          chat.state.actionFailure = { ...outbox, status: 'error', message: payload.message };
          chat.state.actionOutbox = null;
          persist(chat);
        }
        return;
      }
      chat.error = payload.message;
      chat.ready = false;
      chat.ask = null;
      if (chat.state.outbox && chat.state.outbox.requestId === payload.rejectedRequestId) {
        chat.state.outbox = null;
        persist(chat);
      }
      return;
    }
    if (payload.kind !== 'conversation.state' || !Array.isArray(payload.events)) return;
    const { state } = chat;
    if (state.sessionId && payload.sessionId !== state.sessionId) {
      chat.ready = false;
      chat.error = '执行端返回了另一条会话';
      return;
    }
    state.sessionId = payload.sessionId;
    state.title = payload.title || state.title;
    const turnChanged =
      state.turn?.requestId !== payload.turn?.requestId || state.turn?.status !== payload.turn?.status;
    state.turn = payload.turn;
    state.events = payload.events;
    chat.maintenance = typeof payload.maintenance === 'string' && payload.maintenance ? payload.maintenance : null;
    chat.actions = Array.isArray(payload.actions) ? workspaceActions.filter((id) => payload.actions.includes(id)) : [];
    state.operation = payload.operation ?? null;
    const outgoing = state.actionOutbox;
    if (outgoing && state.operation?.number >= outgoing.number) {
      if (state.operation.requestId !== outgoing.requestId || state.operation.action !== outgoing.action ||
          state.operation.sessionId !== outgoing.sessionId) {
        state.actionFailure = { ...outgoing, status: 'error', message: '操作序号已由另一项请求使用，请核对执行端状态' };
      }
      state.actionOutbox = null;
    } else if (outgoing && (!chat.actions.includes(outgoing.action) || outgoing.sessionId !== payload.sessionId)) {
      state.actionFailure = { ...outgoing, status: 'uncertain', message: '执行端会话或可用操作已变更，请在执行端核对结果' };
      state.actionOutbox = null;
    }
    chat.ask = payload.ask;
    chat.ready = true;
    chat.error = '';
    chat.syncedAt = Date.now();
    if (turnChanged) state.updatedAt = new Date().toISOString();
    if (state.outbox && payload.turn?.number >= state.outbox.number) {
      const sameTurn = payload.turn.requestId === state.outbox.requestId;
      if (!sameTurn) chat.error = '执行端已经接受了该序号的另一条消息';
      if (!sameTurn || !state.outbox.stopRequested || payload.turn.status !== 'running') state.outbox = null;
    }
    chat.retryConfirmed = Boolean(state.outbox || state.actionOutbox);
    persist(chat);
  }

  async function poll(chat, refresh) {
    try {
      await register();
      await chat.channel.poll();
      const now = Date.now();
      const reconnected = chat.generation !== chat.channel.generation;
      if (!chat.channel.online) {
        chat.ready = false;
        chat.ask = null;
        return view(chat);
      }
      if (reconnected || !chat.syncId || (refresh && chat.ready)) {
        chat.syncId = randomUUID();
        chat.requestedAt = 0;
        chat.ready = false;
        chat.retryConfirmed = false;
        chat.ask = null;
      }
      chat.generation = chat.channel.generation;
      const idle = now - chat.syncedAt;
      if (chat.ready && idle > REFRESH_MS + 10_000) {
        chat.ready = false;
        chat.ask = null;
        chat.error = '等待执行端重新确认工作区，请检查对端连接。';
      }
      if ((!chat.ready || chat.state.outbox || chat.state.actionOutbox || idle >= REFRESH_MS) && now - chat.requestedAt >= RETRY_MS) {
        chat.requestedAt = now;
        await chat.channel.send({
          kind: 'conversation.get',
          ...target(chat),
          sessionId: chat.state.sessionId || undefined,
        });
      }
      if (chat.retryConfirmed && now - chat.sentAt >= RETRY_MS) await submitOutbox(chat);
    } catch (error) {
      chat.error = messageOf(error);
      chat.ready = false;
      chat.ask = null;
    }
    return view(chat);
  }

  async function discover() {
    try {
      await register();
      const records = await client.listDevices(stop.signal);
      assertActive();
      const peers = records.filter(({ deviceId }) => validPeer(deviceId, machineId));
      const names = { ...index.names };
      for (const { deviceId, name } of peers) names[deviceId] = String(name || deviceId);
      if (JSON.stringify(names) !== JSON.stringify(index.names)) {
        index.names = names;
        saveRecord(indexFile, index);
      }
      const online = new Set(peers.filter((peer) => peer.online).map((peer) => peer.deviceId));
      const results = await Promise.allSettled(
        Array.from(online, async (deviceId) => {
          const channel = link(deviceId, 'controller');
          await channel.poll();
          const current = catalogs.get(deviceId);
          const now = Date.now();
          if (current && now - current.at < (current.received ? REFRESH_MS : RETRY_MS)) return;
          const queryId = randomUUID();
          catalogs.set(deviceId, { queryId, at: now, received: false });
          await channel.send({ kind: 'workspaces.get', queryId });
        }),
      );
      assertActive();
      const failure = results.find((result) => result.status === 'rejected');
      return deviceView(index, online, failure ? messageOf(failure.reason) : '');
    } catch (error) {
      return deviceView(index, new Set(), messageOf(error));
    }
  }

  /**
   * 打开一条远程会话。
   *
   * `resumeSessionId` 让控制端接着**同一条会话**跑：不新建会话，执行端用
   * `thread/resume` 接回它，控制端只负责显示与投递。会话真正写在哪台电脑上，
   * 由执行端自己校验（只接受本机写下的会话）。
   */
  async function open({ conversationId, deviceId, cwd, resumeSessionId }) {
    if (!validId(deviceId) || deviceId === machineId) throw new Error('请选择另一台电脑');
    const peer = knownDevices(index).find((p) => p.deviceId === deviceId);
    if (!peer) throw new Error('找不到这个工作区设备');
    let meta;
    if (conversationId) {
      // A pinned old window still owns its history and receipts. Only the device list follows moves.
      meta = Object.hasOwn(index.recent, conversationId)
        ? index.recent[conversationId]
        : recentRows(index).find((r) => r.conversationId === conversationId);
      if (!meta || meta.deviceId !== deviceId || meta.cwd !== cwd) throw new Error('会话绑定的机器或目录不匹配');
    } else {
      // 按会话打开时目录来自会话自己（那台电脑写过它），不必先在它的项目列表里点开过；
      // 执行端仍会核对目录是否存在、以及这条会话是不是它自己写的。
      if (!resumeSessionId && !index.catalogs[deviceId]?.workspaces.includes(cwd))
        throw new Error('请先在这台电脑上打开一次这个项目');
      meta = {
        conversationId: randomUUID(),
        deviceId,
        deviceName: peer.name,
        cwd,
        sessionId: validId(resumeSessionId) ? resumeSessionId : '',
        title: '新对话',
        updatedAt: new Date().toISOString(),
      };
    }
    const chat = watch(meta);
    persist(chat);
    return poll(chat, true);
  }

  async function request(action, input = {}, { signal } = {}) {
    assertActive();
    signal?.throwIfAborted();
    if (action === 'remoteDevices') {
      listRequest ??= discover().finally(() => {
        listRequest = null;
      });
      return listRequest;
    }
    if (action === 'remoteOpen') return open(input);
    const meta = Object.hasOwn(index.recent, input.conversationId) ? index.recent[input.conversationId] : null;
    if (!meta) throw new Error('找不到这个远程会话');
    if (meta.deviceId !== input.deviceId || meta.cwd !== input.cwd) throw new Error('操作所属工作区不匹配，请重新选择机器和目录');
    const chat = watch(meta);
    if (action === 'remotePoll') return poll(chat, input.refresh === true);
    if (!validId(input.requestId)) throw new Error('缺少远程轮次标识');
    if (action === 'remoteAbort' && chat.state.outbox?.requestId === input.requestId) {
      chat.state.outbox.stopRequested = true;
      persist(chat);
      await submitOutbox(chat);
      return view(chat);
    }
    if (action === 'remoteSend' && chat.state.sentRequests.includes(input.requestId)) return poll(chat, false);
    if (action === 'remoteAction') {
      if (input.sessionId !== chat.state.sessionId) throw new Error('菜单所属会话已变更，请重新打开菜单');
      if (chat.state.sentActionIds?.includes(input.requestId)) return poll(chat, false);
    }
    await poll(chat, false);
    assertActive();
    if (!chat.ready || !chat.channel.online) throw new Error(chat.error || '正在等待执行端确认工作区');
    const { state } = chat;
    if (action === 'remoteAction') {
      if (state.sentActionIds?.includes(input.requestId)) return view(chat);
      if (!chat.actions.includes(input.action)) throw new Error('执行端未启用此菜单动作');
      if (input.sessionId !== state.sessionId) throw new Error('菜单所属会话已变更，请重新打开菜单');
      if (state.outbox || state.actionOutbox || state.operation?.status === 'running') throw new Error('上一项请求仍在执行或等待确认');
      if (input.action !== 'commit' && (!state.sessionId || state.turn?.status === 'running' || chat.maintenance)) throw new Error('请在已有会话空闲后压缩');
      const next = {
        ...state,
        actionOutbox: {
          requestId: input.requestId,
          action: input.action,
          sessionId: state.sessionId,
          number: (state.operation?.number ?? 0) + 1,
        },
        sentActionIds: [...(state.sentActionIds ?? []), input.requestId],
        actionFailure: null,
      };
      saveRecord(chat.file, next);
      chat.state = next;
      await submitOutbox(chat);
    } else if (action === 'remoteSend') {
      const text = input.text;
      if (typeof text !== 'string' || !text.trim() || text.length > REMOTE_LIMITS.maxTextChars)
        throw new Error(`消息长度须在 1 到 ${REMOTE_LIMITS.maxTextChars} 字之间`);
      if (state.sentRequests.includes(input.requestId)) return view(chat);
      if (state.outbox || state.actionOutbox || state.turn?.status === 'running') throw new Error('上一项请求仍在运行或等待执行端确认');
      if (chat.maintenance || (state.operation?.status === 'running' && state.operation.action !== 'commit')) throw new Error('执行端正在处理会话维护');
      state.outbox = { requestId: input.requestId, number: (state.turn?.number ?? 0) + 1, text };
      state.sentRequests.push(input.requestId);
      persist(chat);
      await submitOutbox(chat);
    } else {
      if (!state.turn || state.turn.requestId !== input.requestId || state.turn.status !== 'running')
        throw new Error('这轮操作已经结束');
      const base = { ...target(chat), requestId: input.requestId };
      if (action === 'remoteAbort') await chat.channel.send({ kind: 'turn.abort', ...base });
      else {
        if (!chat.ask || chat.ask.id !== input.askId) throw new Error('这道问题已经结束');
        if (action === 'remoteAskActivity')
          await chat.channel.send({
            kind: 'ask.activity',
            ...base,
            askId: input.askId,
            editing: input.editing === true,
          });
        else if (action === 'remoteAnswer') {
          if (
            input.custom != null &&
            (typeof input.custom !== 'string' || input.custom.length > REMOTE_LIMITS.maxTextChars)
          )
            throw new Error('回答文本过长或格式无效');
          const optionIds = input.optionIds ?? [];
          if (
            !Array.isArray(optionIds) ||
            optionIds.length > 8 ||
            optionIds.some((id) => !chat.ask.options.some((o) => o.id === id))
          )
            throw new Error('选项不属于这道问题');
          await chat.channel.send({
            kind: 'ask.answer',
            ...base,
            askId: input.askId,
            optionIds,
            custom: input.custom,
            cancelled: input.cancelled === true,
          });
        } else throw new Error(`未知远程操作：${action}`);
      }
    }
    return view(chat);
  }

  function dispose({ unregister = false } = {}) {
    if (stop.signal.aborted) return;
    stop.abort();
    try {
      execution.dispose();
    } finally {
      release();
    }
    if (unregister && attemptedRegistration) {
      return Promise.resolve(registration).catch(() => {}).then(() => client.unregisterDevice(machineId, registrationId));
    }
  }

  return { tick, request, dispose, maintain: execution.maintain };
}
