import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { REMOTE_LIMITS } from '@packages/mica-sync/index.js';
import { createRemoteExecution, digest, readRecord, saveRecord, validId, workspaceActions } from './remote-conversations.js';
import { listWorkspaceSessions } from './remote-history.js';
import { createPeerLink } from './remote-link.js';
import { createRemotePairing } from './remote-pairing.js';

const RETRY_MS = 3_000;
const REFRESH_MS = 15_000;
const messageOf = (error) => error?.message || String(error);

/** One instance per local identity and sync account. Project paths are opaque on the controller. */
export function createRemoteWorkspaces({
  dataDirectory,
  accountId,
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
  const directory = join(dataDirectory, 'workspaces', digest(serverUrl, accountId, machineId));
  const indexFile = join(directory, 'recent.json');
  const release = acquireProcessLock(join(directory, 'launcher'));
  if (!release) throw new Error('另一 Mica 实例正在管理这台机器的远程工作区');
  let index, pairing;
  try {
    index = readRecord(indexFile, { recent: {}, catalogs: {} });
    pairing = createRemotePairing({ dataDirectory: directory, accountId, serverUrl, machineId, name, client });
  } catch (error) {
    release();
    throw error;
  }
  const stop = new AbortController();
  const links = new Map();
  const watching = new Map();
  const catalogs = new Map();
  let devices = [];
  let devicesError = '';
  let listRequest = null;

  const execution = createRemoteExecution({
    directory,
    machineId,
    hostPool,
    executable,
    history,
    availableActions,
    authorized: (peerId, cwd) =>
      !stop.signal.aborted && Boolean(pairing.keysFor(peerId, 'device')) && workspaces().includes(cwd),
  });

  function link(peerId, role) {
    if (peerId === machineId || !validId(peerId)) throw new Error('请选择另一台已配对的电脑');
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
          keys: () => pairing.keysFor(peerId, role),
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
    if (!workspaces().length) return;
    await pairing.tick({ signal: stop.signal });
    stop.signal.throwIfAborted();
    const matched = await Promise.allSettled(
      pairing.controllers().map(async ({ deviceId }) => {
        const channel = link(deviceId, 'device');
        await execution.flush(deviceId, channel.send);
        await channel.poll(800);
        await execution.flush(deviceId, channel.send);
      }),
    );
    for (const result of matched) if (result.status === 'rejected') throw result.reason;
  }

  function metadata(state) {
    const { conversationId, deviceId, deviceName, cwd, title, sessionId, updatedAt } = state;
    return { conversationId, deviceId, deviceName, cwd, title, sessionId, updatedAt };
  }

  function persist(chat) {
    saveRecord(chat.file, chat.state);
    const meta = metadata(chat.state);
    if (JSON.stringify(index.recent[meta.conversationId]) === JSON.stringify(meta)) return;
    index.recent[meta.conversationId] = meta;
    saveRecord(indexFile, index);
  }

  function recent() {
    const rows = Object.values(index.recent);
    const known = new Set(rows.map((r) => `${r.deviceId}:${r.sessionId}:${r.cwd}`));
    const reportedDirectories = new Map();
    for (const peer of pairing.devices()) {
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
        chat.error = '等待执行端重新确认工作区。若等待时间较长，请检查对端的配对与目录授权。';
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
      devices = (await client.listDevices()).filter((device) => device.deviceId !== machineId);
      devicesError = '';
      await Promise.all(
        pairing.devices().map(async ({ deviceId }) => {
          if (!devices.some((device) => device.deviceId === deviceId && device.online)) return;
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
    } catch (error) {
      devicesError = messageOf(error);
      devices = devices.map((device) => ({ ...device, online: false }));
    }
    return {
      devices,
      paired: pairing
        .devices()
        .map(({ deviceId, name }) => ({ deviceId, name, workspaces: index.catalogs[deviceId]?.workspaces ?? [] })),
      recent: recent(),
      serving: { workspaces: workspaces(), peers: pairing.controllers() },
      error: devicesError,
    };
  }

  async function open({ conversationId, deviceId, cwd }) {
    if (!validId(deviceId) || deviceId === machineId) throw new Error('请选择另一台电脑');
    const peer = pairing.devices().find((p) => p.deviceId === deviceId);
    if (!peer) throw new Error('请先配对这台电脑');
    let meta;
    if (conversationId) {
      // A pinned old window still owns its history and receipts. Only the device list follows moves.
      meta = Object.hasOwn(index.recent, conversationId)
        ? index.recent[conversationId]
        : recent().find((r) => r.conversationId === conversationId);
      if (!meta || meta.deviceId !== deviceId || meta.cwd !== cwd) throw new Error('会话绑定的机器或目录不匹配');
    } else {
      if (!index.catalogs[deviceId]?.workspaces.includes(cwd)) throw new Error('请选择执行端授权的目录');
      meta = {
        conversationId: randomUUID(),
        deviceId,
        deviceName: peer.name,
        cwd,
        sessionId: '',
        title: '新对话',
        updatedAt: new Date().toISOString(),
      };
    }
    const chat = watch(meta);
    persist(chat);
    return poll(chat, true);
  }

  async function request(action, input = {}, { signal } = {}) {
    stop.signal.throwIfAborted();
    if (action === 'remoteDevices') {
      listRequest ??= discover().finally(() => {
        listRequest = null;
      });
      return listRequest;
    }
    if (action === 'remotePairCode') {
      if (!workspaces().length) throw new Error('请先在这台电脑上选择允许访问的工作区');
      return pairing.createCode();
    }
    if (action === 'remotePair') {
      if (!validId(input.deviceId) || input.deviceId === machineId) throw new Error('请选择另一台电脑');
      const result = await pairing.pair(input.deviceId, input.code, {
        signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
      });
      stop.signal.throwIfAborted();
      if (!result.ok) throw new Error(result.error);
      catalogs.delete(input.deviceId);
      return { ok: true };
    }
    if (action === 'remoteRevoke') {
      const result = pairing.revoke(input.deviceId);
      execution.maintain();
      return result;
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

  function dispose() {
    if (stop.signal.aborted) return;
    stop.abort();
    try {
      execution.dispose();
    } finally {
      release();
    }
  }

  return { tick, request, dispose };
}
