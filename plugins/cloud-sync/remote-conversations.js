import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js';
import { REMOTE_LIMITS } from '@packages/mica-sync/index.js';
import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js';
import { createRemoteHostPool } from './remote-host.js';
import { readWorkspaceHistory } from './remote-history.js';

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

export const workspaceActions = ['commit', 'compact-tool-results', 'compact-quick', 'compact-model'];
function enabledWorkspaceActions() {
  const disabled = readDisabledPluginIds();
  return workspaceActions.filter((action) => !disabled.has(action === 'commit' ? 'commit' : 'session-compact'));
}

export function readRecord(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function saveRecord(file, value) {
  writeTextFileAtomic(file, JSON.stringify(value));
}

// The relay has a per-frame byte limit. Keep room for the live Ask card and the envelope.
// Each streamed item replaces its previous projection, so a long answer costs one row.
const EVENT_BYTES = 48 * 1024;
const MAX_ROWS = 160;

function clip(text, limit) {
  if (typeof text !== 'string') return undefined;
  return text.length > limit ? `${text.slice(0, limit)}…（已截断）` : text;
}

function putRow(record, seq, payload) {
  const entry = { seq, payload };
  const index = record.events.findIndex((row) => row.seq === seq);
  if (index >= 0) record.events[index] = entry;
  else record.events.push(entry);
  while (record.events.length > MAX_ROWS) record.events.shift();
}

function boundedEvents(events) {
  let size = 2;
  let i = events.length;
  while (i > 0) {
    size += Buffer.byteLength(JSON.stringify(events[i - 1])) + 1;
    if (size > EVENT_BYTES) break;
    i--;
  }
  return i > 0 ? events.slice(i) : events;
}

function putEvent(record, requestId, event) {
  const item = event.item;
  if (!item?.id) {
    if (event.type === 'error' || event.type === 'warning') {
      putRow(record, `${requestId}:${event.type}`, {
        kind: 'turn.event',
        requestId,
        event: { type: event.type, message: clip(event.message, 1000) },
      });
    }
    return;
  }
  const projection = { id: item.id, type: item.type, status: item.status };
  for (const [field, limit] of [
    ['text', 8000],
    ['command', 1000],
    ['aggregated_output', 1800],
    ['message', 1000],
  ]) {
    if (typeof item[field] === 'string') projection[field] = clip(item[field], limit);
  }
  if (typeof item.exit_code === 'number') projection.exit_code = item.exit_code;
  putRow(record, `${requestId}:${item.id}`, {
    kind: 'turn.event',
    requestId,
    event: { type: event.type, item: projection },
  });
}

function applyHistory(record, history) {
  record.title = history.title || record.title;
  record.events = [];
  for (const [i, message] of history.messages.entries()) {
    const id = `history-${i}`;
    if (message.role === 'user')
      putRow(record, id, { kind: 'turn.local', requestId: id, text: clip(message.text, 8000) });
    if (message.role === 'assistant')
      putEvent(record, id, { type: 'item.completed', item: { id, type: 'agent_message', text: message.text } });
  }
}

/** Only the serving machine constructs a host, after checking the account channel and cwd. */
export function createRemoteExecution({
  directory,
  machineId,
  authorized,
  executable,
  hostPool = createRemoteHostPool,
  history = readWorkspaceHistory,
  availableActions = enabledWorkspaceActions,
}) {
  const conversations = new Map();
  const owners = new WeakMap();
  const hosts = hostPool({ executable, onEvent, onClose });
  let disposed = false;

  function save(chat) {
    chat.record.events = boundedEvents(chat.record.events);
    saveRecord(chat.file, chat.record);
  }

  function saveReceipt(chat) {
    try {
      save(chat);
      chat.receiptDirty = false;
    } catch {
      // The acceptance on disk still prevents a replay. Retry the final receipt from the
      // normal service tick without rerunning the workspace operation.
      chat.receiptDirty = true;
    }
  }

  function settle(chat, status, error) {
    const { turn } = chat.record;
    if (turn?.status !== 'running') return;
    turn.status = status;
    if (error) turn.error = clip(error, 1000);
    putRow(chat.record, `${turn.requestId}:done`, { kind: 'turn.done', ...turn });
    chat.revision++;
    save(chat);
  }

  function onEvent(connection, event) {
    const chat = owners.get(connection);
    if (!chat || chat.connection !== connection) return;
    if (event.type === 'ask.updated') {
      chat.revision++;
      return;
    }
    if (event.type === 'maintenance') {
      chat.maintenance = event.active ? clip(event.label, 100) || '会话维护' : null;
      chat.revision++;
      return;
    }
    if (event.type === 'history.replaced') {
      const { sessionId, cwd } = chat.record;
      if (!permitted(chat.record.peerId, cwd) || connection.sessionId !== sessionId) return;
      const saved = history({ machineId, cwd, sessionId });
      if (saved) {
        applyHistory(chat.record, saved);
        chat.revision++;
        save(chat);
      }
      return;
    }
    // A handoff or a plugin follow-up turn has no controller turn.start. Give it a receipt so
    // Stop and Ask can address it even though no local message was sent.
    if (event.type === 'turn.started' && chat.record.turn?.status !== 'running') {
      const requestId = randomUUID();
      chat.record.turn = { requestId, number: (chat.record.turn?.number ?? 0) + 1, status: 'running' };
      chat.stopping = false;
      if (chat.pluginInput) {
        putRow(chat.record, `${requestId}:user`, { kind: 'turn.local', requestId, text: chat.pluginInput });
        chat.pluginInput = null;
      }
      chat.revision++;
      save(chat);
      return;
    }
    if (event.type === 'turn.input') {
      chat.pluginInput = clip(event.text, 8000);
      return;
    }
    if (chat.record.turn?.status !== 'running') return;
    if (event.type === 'turn.completed') {
      const status = event.turn.status;
      settle(
        chat,
        status === 'completed' ? 'ok' : status === 'interrupted' ? 'aborted' : 'error',
        event.turn.error?.message,
      );
    } else if (event.type === 'text.delta' || event.type === 'text.rollback') {
      if (event.itemId)
        putEvent(chat.record, chat.record.turn.requestId, {
          type: 'item.updated',
          item: { id: event.itemId, type: 'agent_message', text: event.text },
        });
      chat.revision++;
    } else {
      putEvent(chat.record, chat.record.turn.requestId, event);
      chat.revision++;
    }
  }

  function onClose(connection, reason) {
    const chat = owners.get(connection);
    if (!chat || chat.connection !== connection) return;
    chat.connection = null;
    chat.maintenance = null;
    chat.pluginInput = null;
    settle(chat, 'error', reason);
    chat.revision++;
  }

  function permitted(peerId, cwd) {
    return !disposed && authorized(peerId, cwd);
  }

  function attach(peerId, target) {
    const { conversationId, cwd, sessionId, syncId } = target;
    const key = digest(peerId, conversationId);
    let chat = conversations.get(key);
    if (!chat) {
      const file = join(directory, 'execution', `${key}.json`);
      const record = readRecord(file, null) ?? {
        conversationId,
        cwd,
        peerId,
        sessionId: '',
        title: '新对话',
        events: [],
        turn: null,
      };
      if (record.cwd !== cwd || record.conversationId !== conversationId || record.peerId !== peerId)
        throw new Error('会话绑定的机器或目录不匹配');
      if (sessionId && record.sessionId && sessionId !== record.sessionId) throw new Error('会话身份不匹配');
      if (!record.sessionId && sessionId) {
        if (!validId(sessionId)) throw new Error('会话标识无效');
        const saved = history({ machineId, cwd, sessionId });
        if (!saved) throw new Error('执行端找不到属于这个工作区的会话');
        applyHistory(record, saved);
        record.sessionId = sessionId;
      } else if (record.sessionId && record.turn?.status === 'running') {
        const saved = history({ machineId, cwd, sessionId: record.sessionId });
        if (saved) applyHistory(record, saved);
      }
      chat = { key, file, record, connection: null, revision: 1, sent: 0, syncId, stopping: false, editingUntil: 0 };
      // A recorded start survives a process exit. Reattachment must never replay its tools.
      settle(chat, 'error', '执行端进程已退出，请核对上一轮结果');
      if (record.operation?.status === 'running') {
        record.operation.status = 'uncertain';
        record.operation.message = '执行端已重启，请在执行机器上核对操作结果';
        save(chat);
      }
      conversations.set(key, chat);
    }
    if (chat.record.cwd !== cwd || (sessionId && chat.record.sessionId !== sessionId))
      throw new Error('会话绑定的项目或会话身份不匹配');
    chat.syncId = syncId;
    chat.touched = Date.now();
    chat.revision++;
    return chat;
  }

  async function openBoundHost(chat) {
    const { record } = chat;
    const connection = await hosts.open({
      cwd: record.cwd,
      conversationId: chat.key,
      resumeSessionId: record.sessionId || undefined,
    });
    if (!permitted(record.peerId, record.cwd) || conversations.get(chat.key) !== chat) {
      hosts.close(connection);
      throw new Error('该工作区的远程授权已结束');
    }
    if (record.sessionId && connection.sessionId !== record.sessionId) throw new Error('执行端会话与绑定不一致');
    chat.connection = connection;
    owners.set(connection, chat);
    return connection;
  }

  async function execute(chat, text) {
    const { record } = chat;
    const turn = record.turn;
    try {
      const connection = await openBoundHost(chat);
      if (chat.stopping) {
        settle(chat, 'aborted');
        return;
      }
      // A workspace Commit may have been accepted while the host was starting. Publish the
      // new session id on the current record, which also contains that operation's receipt.
      chat.record.sessionId = connection.sessionId;
      save(chat);
      await hosts.send(connection, text, { allowSteer: false });
      if (chat.stopping && chat.record.turn === turn && turn.status === 'running') await stopTurn(chat);
    } catch (error) {
      if (chat.record.turn === turn) settle(chat, 'error', error.message);
    }
  }

  async function runAction(chat, operation, controller) {
    const { action, sessionId } = operation;
    try {
      let result;
      if (action === 'commit') {
        result = await hosts.commit(chat.record.cwd, { sessionId, signal: controller.signal });
      } else {
        const connection = await openBoundHost(chat);
        controller.signal.throwIfAborted();
        result = await hosts.compact(connection, action.slice('compact-'.length), sessionId);
      }
      if (controller.signal.aborted) return;
      if (result.ok) operation.status = 'ok';
      else if (['unknown', 'timeout', 'cancelled'].includes(result.outcome)) operation.status = 'uncertain';
      else if (['skipped', 'busy', 'declined'].includes(result.outcome)) operation.status = 'skipped';
      else operation.status = 'error';
      operation.message = clip(result.message, 1600);
    } catch (error) {
      if (controller.signal.aborted) return;
      operation.status = 'error';
      operation.message = clip(error.message || String(error), 1600);
    } finally {
      if (chat.actionController === controller) {
        chat.actionController = null;
        chat.revision++;
        saveReceipt(chat);
      }
    }
  }

  function acceptAction(chat, payload) {
    const { requestId, number, action, sessionId } = payload;
    const { record } = chat;
    const last = record.operation;
    if (last?.requestId === requestId && last.number === number && last.action === action && last.sessionId === sessionId) return;
    if (!Number.isSafeInteger(number) || number !== (last?.number ?? 0) + 1 || last?.requestId === requestId)
      throw new Error('操作序号已变更，请刷新会话');
    if (last?.status === 'running') throw new Error('上一项操作仍在执行');
    if (!workspaceActions.includes(action) || !availableActions().includes(action)) throw new Error('执行端未启用此菜单动作');
    if (sessionId !== record.sessionId) throw new Error('菜单所属会话已变更，请重新打开菜单');
    if (action !== 'commit' && (!validId(sessionId) || record.turn?.status === 'running' || chat.connection?.activeTurnId || chat.maintenance))
      throw new Error('请在已有会话空闲后压缩');
    const operation = { requestId, number, action, sessionId, status: 'running' };
    // Persist the acceptance before starting Git or handing a rewrite to the live session.
    const next = { ...record, operation };
    saveRecord(chat.file, next);
    chat.record = next;
    const controller = new AbortController();
    chat.actionController = controller;
    void runAction(chat, operation, controller);
  }

  async function stopTurn(chat) {
    const { turn } = chat.record;
    chat.stopping = true;
    if (!chat.connection?.activeTurnId || chat.interrupting === turn) return;
    chat.interrupting = turn;
    try {
      await hosts.interrupt(chat.connection);
    } catch (error) {
      if (chat.interrupting === turn) chat.interrupting = null;
      throw error;
    }
  }

  async function receive(peerId, payload) {
    const { conversationId, cwd, syncId, requestId } = payload;
    if (!validId(conversationId) || !validId(syncId)) throw new Error('远程会话标识无效');
    if (!permitted(peerId, cwd)) throw new Error('执行端未授权这个工作区');
    if (payload.kind === 'conversation.get') {
      attach(peerId, payload);
      return;
    }
    const chat = conversations.get(digest(peerId, conversationId));
    if (!chat || chat.record.cwd !== cwd || chat.syncId !== syncId) throw new Error('请重新连接这个远程会话');
    if (!validId(requestId)) throw new Error('缺少轮次标识');
    const record = chat.record;
    const turn = record.turn;
    chat.revision++;
    if (payload.kind === 'action.run') return acceptAction(chat, payload);
    if (payload.kind === 'turn.cancel') {
      if (turn?.requestId === requestId && turn.number === payload.number) {
        if (turn.status === 'running') await stopTurn(chat);
        return;
      }
      // Cancel can arrive before start after an ambiguous network failure. Reserve the same
      // turn number so a late start cannot run. An older cancel must never stop a newer turn.
      if (!Number.isSafeInteger(payload.number) || payload.number !== (turn?.number ?? 0) + 1 || turn?.status === 'running') return;
      const cancelled = { requestId, number: payload.number, status: 'aborted' };
      const next = { ...record, turn: cancelled, events: [...record.events] };
      putRow(next, `${requestId}:done`, { kind: 'turn.done', ...cancelled });
      next.events = boundedEvents(next.events);
      saveRecord(chat.file, next);
      chat.record = next;
      return;
    }
    if (payload.kind === 'turn.start') {
      if (turn?.requestId === requestId && turn.number === payload.number) return;
      if (!Number.isSafeInteger(payload.number) || payload.number !== (turn?.number ?? 0) + 1)
        throw new Error('轮次已变更，请刷新会话');
      if (turn?.status === 'running' || chat.connection?.activeTurnId) throw new Error('这个会话已有一轮在运行');
      if (chat.maintenance || (record.operation?.status === 'running' && record.operation.action !== 'commit'))
        throw new Error('执行端正在处理会话维护');
      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > REMOTE_LIMITS.maxTextChars)
        throw new Error('远程消息为空或过长');
      const next = {
        ...record,
        events: [...record.events],
        turn: { requestId, number: payload.number, status: 'running' },
      };
      if (!next.sessionId) next.title = clip(payload.text.trim(), 60);
      putRow(next, `${requestId}:user`, { kind: 'turn.local', requestId, text: payload.text });
      next.events = boundedEvents(next.events);
      saveRecord(chat.file, next); // Commit the receipt before spawning or handing text to the agent.
      chat.record = next;
      chat.stopping = false;
      void execute(chat, payload.text);
      return;
    }
    if (turn?.requestId !== requestId || turn.status !== 'running') return;
    if (payload.kind === 'turn.abort') {
      await stopTurn(chat);
    } else if (chat.connection?.ask?.id === payload.askId && validId(payload.askId)) {
      if (payload.kind === 'ask.answer') {
        const result = await hosts.answer(chat.connection, {
          askId: payload.askId,
          optionIds: payload.optionIds,
          custom: payload.custom,
          cancelled: payload.cancelled === true,
        });
        if (!result.ok && chat.connection?.ask?.id === payload.askId)
          throw new Error(result.error || '执行端未接受该回答');
      } else if (payload.kind === 'ask.activity') {
        chat.editingUntil = payload.editing ? Date.now() + 5_000 : 0;
        await hosts.activity(chat.connection, { askId: payload.askId, editing: payload.editing === true });
      }
    }
  }

  async function flush(peerId, send) {
    for (const chat of conversations.values()) {
      const { record } = chat;
      if (record.peerId !== peerId || !permitted(peerId, record.cwd) || chat.sent === chat.revision) continue;
      const revision = chat.revision;
      record.events = boundedEvents(record.events);
      await send({
        kind: 'conversation.state',
        conversationId: record.conversationId,
        cwd: record.cwd,
        syncId: chat.syncId,
        sessionId: record.sessionId,
        title: record.title,
        turn: record.turn,
        actions: availableActions(),
        operation: record.operation ?? null,
        maintenance: chat.maintenance ?? null,
        ask: chat.connection?.ask ?? null,
        events: record.events,
      });
      chat.sent = revision;
    }
  }

  function maintain() {
    for (const [key, chat] of conversations) {
      if (chat.receiptDirty) saveReceipt(chat);
      if (permitted(chat.record.peerId, chat.record.cwd)) {
        if (chat.editingUntil && Date.now() >= chat.editingUntil) {
          chat.editingUntil = 0;
          void hosts.releaseAskPause(chat.connection);
        }
        if (chat.connection || chat.actionController || chat.record.turn?.status === 'running' || Date.now() - chat.touched < 15 * 60_000)
          continue;
      }
      chat.stopping = true;
      if (chat.actionController) {
        chat.actionController.abort();
        chat.actionController = null;
        chat.record.operation.status = 'uncertain';
        chat.record.operation.message = '执行端授权或连接已结束，请在执行机器上核对结果';
        saveReceipt(chat);
      }
      hosts.close(key);
      settle(chat, 'aborted');
      if (!chat.receiptDirty) conversations.delete(key);
    }
    hosts.reapIdle();
  }

  return {
    receive,
    flush,
    maintain,
    dispose() {
      disposed = true;
      maintain();
      hosts.disposeAll();
    },
  };
}
