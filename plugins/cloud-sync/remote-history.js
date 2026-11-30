import { micaSession } from '@packages/mica-session/index.js';

/**
 * 执行电脑（B）的会话目录与历史投影，**只读**，供控制端（A）在加密通道里查看。
 *
 * 投影在会话所属的那台机器上完成：B 读自己的磁盘，只把有界文本经加密帧（96 KiB）回给 A。
 * A 不执行这些历史，也不需要文件同步——关掉同步后这条路径照常可用，所以边界按 UTF-8
 * 字节算，而不是按条数拍脑袋。
 *
 * 三条不变量：归属必须是这台机器自己的（`originMachineId === machineId`，B 同步来的副本
 * 与无归属的旧会话都不算）；`cwd` 与这台机器公布的目录逐字相同（只忽略结尾分隔符，不做
 * 前缀匹配）；只交出 user/assistant 纯文本（图片、工具明细、notice 都不出去）。
 */

/** 投影边界。`maxHistoryBytes` 是明文预算，base64 后约 43 KiB，仍在加密帧上限之内。 */
export const REMOTE_HISTORY_LIMITS = {
  maxSessions: 50,
  /** 最多扫多少条本机摘要（列表按更新时间倒序，更旧的不进候选）。 */
  scannedSessions: 200,
  maxMessages: 200,
  maxMessageBytes: 8 * 1024,
  maxHistoryBytes: 32 * 1024,
  /** 一页目录（50 条 × 标题 + 路径）也要留在同一帧里。 */
  maxListBytes: 24 * 1024,
  maxTitleChars: 120,
  /** 超长路径不截断着交出去：A 随后要拿它原样作为目录键。 */
  maxPathChars: 512,
  /** 执行端自动公布的「自己用过的项目」条数上限。 */
  maxProjects: 24,
};

export class RemoteHistoryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RemoteHistoryError';
  }
}

const MACHINE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function normalizeMachineId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return MACHINE_ID_PATTERN.test(id) ? id : null;
}

function normalizeSessionId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return SESSION_ID_PATTERN.test(id) ? id : null;
}

/** 只去掉结尾的分隔符；相对路径不能表达「B 上的哪个目录」，直接不匹配。 */
function normalizeWorkspace(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const absolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  if (!absolute) return null;
  const withoutTrailing = trimmed.replace(/[\\/]+$/, '');
  return withoutTrailing || trimmed;
}

function normalizeWorkspaces(workspaces) {
  if (!Array.isArray(workspaces)) return [];
  const result = [];
  for (const value of workspaces) {
    const normalized = normalizeWorkspace(value);
    if (normalized && !result.includes(normalized)) result.push(normalized);
  }
  return result;
}

function byteSize(text) {
  return Buffer.byteLength(text, 'utf8');
}

/** 按字节截断，末尾补省略号；不会把一个多字节字符切成半个。 */
function truncateToBytes(text, maxBytes) {
  if (byteSize(text) <= maxBytes) return { text, truncated: false };
  const suffix = '…';
  let budget = maxBytes - byteSize(suffix);
  let used = 0;
  let kept = '';
  for (const char of text) {
    const size = byteSize(char);
    if (used + size > budget) break;
    used += size;
    kept += char;
  }
  return { text: `${kept}${suffix}`, truncated: true };
}

function clipTitle(value, fallback) {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title) return fallback;
  return title.length > REMOTE_HISTORY_LIMITS.maxTitleChars
    ? `${title.slice(0, REMOTE_HISTORY_LIMITS.maxTitleChars)}…`
    : title;
}

/** 路径按原样交回（A 随后用它做精确匹配），超长的直接判不可用。 */
function usablePath(value) {
  const path = typeof value === 'string' ? value.trim() : '';
  if (!path || path.length > REMOTE_HISTORY_LIMITS.maxPathChars) return null;
  return path;
}

/** 插件里只需要一个 store：目录与正文通常发生在同一次交互里。`store` 仅供测试注入。 */
let sharedStore = null;

function resolveStore(store) {
  if (store) return store;
  sharedStore ??= new micaSession.SessionStore();
  return sharedStore;
}

/**
 * B 的只读会话目录：`[{ sessionId, cwd, title, updatedAt, createdAt, turnState }]`，
 * 按更新时间倒序，最多 `maxSessions` 条。`workspaces` 为空表示没有已知项目，返回空列表。
 */
export function listWorkspaceSessions({ machineId, workspaces, store } = {}) {
  const owner = normalizeMachineId(machineId);
  if (!owner) {
    throw new RemoteHistoryError('machineId 无效：只能按执行电脑自己的身份列出它的历史');
  }
  const allowed = normalizeWorkspaces(workspaces);
  if (allowed.length === 0) return [];

  const summaries = resolveStore(store).list(REMOTE_HISTORY_LIMITS.scannedSessions);
  const sessions = [];
  let budget = REMOTE_HISTORY_LIMITS.maxListBytes;
  for (const summary of summaries) {
    if (sessions.length >= REMOTE_HISTORY_LIMITS.maxSessions || budget <= 0) break;
    // 归属不明（没有 originMachineId）或属于别的机器：都不是这台电脑自己的历史。
    if (normalizeMachineId(summary.originMachineId) !== owner) continue;
    const cwd = usablePath(summary.cwd);
    if (!cwd || !allowed.includes(normalizeWorkspace(cwd))) continue;
    const row = {
      sessionId: summary.id,
      cwd,
      title: clipTitle(summary.title, summary.id),
      updatedAt: summary.updatedAt,
      createdAt: summary.createdAt ?? null,
      turnState: summary.turnState ?? 'completed',
    };
    const size = byteSize(JSON.stringify(row));
    if (size > budget) break;
    budget -= size;
    sessions.push(row);
  }
  return sessions;
}

/**
 * B 自己用过的项目：本机会话出现过的目录，最近使用的在前（去重后的绝对路径）。
 *
 * 执行端不再预先挑选要开放哪些目录——控制端看得到的，就是这台电脑自己的项目。
 * 归属判定与历史投影同一套：`originMachineId === machineId`，从别的机器同步来的副本
 * 与无归属的旧会话都不是它的项目。相对路径表达不了「B 上的哪个目录」，超长路径随后
 * 要原样当目录键，两者都跳过。
 */
export function listWorkspaceProjects({ machineId, store, maxProjects } = {}) {
  const owner = normalizeMachineId(machineId);
  if (!owner) {
    throw new RemoteHistoryError('machineId 无效：只能按执行电脑自己的身份列出它的项目');
  }
  const limit =
    typeof maxProjects === 'number' && Number.isFinite(maxProjects) && maxProjects >= 1
      ? Math.min(Math.floor(maxProjects), REMOTE_HISTORY_LIMITS.maxProjects)
      : REMOTE_HISTORY_LIMITS.maxProjects;
  const projects = [];
  for (const summary of resolveStore(store).list(REMOTE_HISTORY_LIMITS.scannedSessions)) {
    if (projects.length >= limit) break;
    if (normalizeMachineId(summary.originMachineId) !== owner) continue;
    const path = usablePath(summary.cwd);
    if (!path) continue;
    const project = normalizeWorkspace(path);
    if (!project || projects.includes(project)) continue;
    projects.push(project);
  }
  return projects;
}

/** 只有 user/assistant 的纯文本；`notice`、`toolResult`、图片块都不参与投影。 */
function conversationRows(session) {
  const conversation = Array.isArray(session?.snapshot?.conversationMessages)
    ? session.snapshot.conversationMessages
    : [];
  const rows = [];
  for (const message of conversation) {
    if (!message || typeof message !== 'object') continue;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = textOf(message.displayContent ?? message.content);
    if (text) rows.push({ role: message.role, text });
  }
  return rows;
}

function textOf(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim();
      if (text) parts.push(text);
    }
  }
  return parts.join('\n');
}

/** 最近的若干条消息，按字节预算从后往前收；放不下的整条丢掉。 */
function boundedMessages(rows) {
  const kept = rows.slice(-REMOTE_HISTORY_LIMITS.maxMessages);
  let truncated = kept.length < rows.length;
  let budget = REMOTE_HISTORY_LIMITS.maxHistoryBytes;
  const messages = [];
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const limited = truncateToBytes(kept[index].text, REMOTE_HISTORY_LIMITS.maxMessageBytes);
    if (limited.truncated) truncated = true;
    const size = byteSize(limited.text);
    if (size > budget) {
      truncated = true;
      break;
    }
    budget -= size;
    messages.unshift({ role: kept[index].role, text: limited.text });
  }
  return { messages, truncated };
}

/** 归属 / 目录 / id 三项都通过才交出会话本体；任一项不成立都当「不归这台机器」。 */
function resolveWorkspaceSession({ machineId, cwd, sessionId, store } = {}) {
  const owner = normalizeMachineId(machineId);
  const workspace = normalizeWorkspace(cwd);
  const id = normalizeSessionId(sessionId);
  if (!owner || !workspace || !id) return null;
  let session;
  try {
    session = resolveStore(store).load(id);
  } catch {
    return null;
  }
  if (!session || session.id !== id) return null;
  // 缺归属就是「不知道是谁的」：宁可读不到，也不能拿一条别处的会话冒充远程历史。
  if (normalizeMachineId(session.originMachineId) !== owner) return null;
  if (normalizeWorkspace(session.cwd) !== workspace) return null;
  if (!usablePath(session.cwd)) return null;
  return session;
}

/**
 * 恢复验证：这条会话确实是 `machineId` 那台机器在 `cwd` 里写的。通过时只回元信息。
 */
export function readWorkspaceSession({ machineId, cwd, sessionId, store } = {}) {
  const session = resolveWorkspaceSession({ machineId, cwd, sessionId, store });
  if (!session) return null;
  return {
    sessionId: session.id,
    cwd: session.cwd,
    title: clipTitle(session.title, session.id),
    updatedAt: session.updatedAt,
    createdAt: session.createdAt ?? null,
    turnState: session.turnState ?? 'completed',
    messageCount: conversationRows(session).length,
  };
}

/**
 * 一段可直接放进加密帧的历史：`{ sessionId, cwd, title, updatedAt, messages, messageCount, truncated }`。
 *
 * `messages` 为 `[{ role: 'user' | 'assistant', text }]`，受 `REMOTE_HISTORY_LIMITS` 的
 * 条数与字节双重限制。归属、目录、id 任一不成立都返回 null。
 */
export function readWorkspaceHistory({ machineId, cwd, sessionId, store } = {}) {
  const session = resolveWorkspaceSession({ machineId, cwd, sessionId, store });
  if (!session) return null;
  const rows = conversationRows(session);
  const { messages, truncated } = boundedMessages(rows);
  return {
    sessionId: session.id,
    cwd: session.cwd,
    title: clipTitle(session.title, session.id),
    updatedAt: session.updatedAt,
    messages,
    messageCount: rows.length,
    truncated,
  };
}
