/**
 * 一条已落盘会话的只读投影：把宿主的会话消息折成轮次，再按三种成本给视图。
 *
 * 数据来源是 `ctx.historicalSessions`（宿主对持久化会话的只读投影，本地 SQLite 与云端
 * Session Service 同一份形状）。插件看不到存储实现：正文来自 `messages`，工具调用来自
 * `toolCalls`（参数与结果都已按预算截断）。
 *
 * 视图按「先定位、再读」分三档，成本递增：
 * - `renderStatus`     状态：这条会话是什么、停在哪、最后一轮是什么
 * - `renderTurnIndex`  轮次索引：每轮一行，用来定位「第几轮」
 * - `grepSession`      命中行：在对话里搜关键词，只回匹配的那几行
 * - `renderTranscript` 正文：按字符预算截断的完整对话
 * - `renderToolCalls`  工具：这一轮 / 最近几次工具调用的参数与结果
 *
 * 四个视图都有硬上限：输出直接进调用方的上下文，而「反复查看」是这个能力的常态。
 * 所以一律保新丢旧，并且丢了多少要明说。
 */
import type { PluginHistoricalSession, PluginHistoricalToolCall } from '@packages/mica-plugin/index.js';

/** 单条消息在完整视图里的上限：再长就该分段读了。 */
const PER_MESSAGE_CHARS = 4_000;
/** 低于这个预算就不再塞新的一块，免得出现半句话。 */
const MIN_BLOCK_CHARS = 240;
/** 一条工具行至少要占这么点预算才值得画：再短就只剩工具名，读者还得再问一次。 */
const MIN_TOOL_LINE_CHARS = 60;

export const DEFAULT_TRANSCRIPT_CHARS = 8_000;
export const MAX_TRANSCRIPT_CHARS = 60_000;
export const DEFAULT_TURN_INDEX_LIMIT = 10;
export const MAX_TURN_INDEX_LIMIT = 20;
export const DEFAULT_LIST_LIMIT = 10;
export const MAX_LIST_LIMIT = 20;

/**
 * 投影里能用的消息形状。
 *
 * 只取需要的几个字段：`PluginHistoricalSession.messages` 的结构比这里宽（带图片块、
 * usage、命令标记），本插件不渲染它们，也就不把它们抄进来。
 */
export type ProjectionMessage = {
  role?: unknown;
  content?: unknown;
  sentAt?: unknown;
  finishedAt?: unknown;
};

/** 一轮：一条（或几条连续的用户消息）加上它得到的回答。 */
export type SessionTurn = {
  /** 从 1 开始的轮次号，与 `view: "turns"` 里的数字同一口径。 */
  number: number;
  /** 用户这一侧最早一次发送时间（Unix ms），没有记录时缺省。 */
  askedAt?: number;
  /** 助手这一侧最后一次结束时间（Unix ms）。 */
  answeredAt?: number;
  inputs: string[];
  answer: string;
  /** 这一轮里跑过的工具调用，按发生顺序；没有工具记录时是空表。 */
  tools: SessionToolCall[];
  /**
   * 落在这一轮里的用户消息序号（1 起，按 provider 消息计数）。
   *
   * 工具调用只带「之前发生过几条用户消息」，靠这张表对回轮次——而不是让宿主猜轮次号：
   * 一轮怎么折（连续重发合并、只有助手的开场轮）是本文件的事，宿主不该重复一遍。
   */
  userOrdinals: number[];
};

/** 一次工具调用：名字 + 参数 + 结果，三段都已按预算截断。 */
export type SessionToolCall = {
  name: string;
  input?: string;
  result?: string;
  isError?: boolean;
  durationMs?: number;
};

export type SessionProjection = {
  id: string;
  title: string;
  cwd: string;
  createdAt?: string;
  updatedAt: string;
  turnState: string;
  turns: SessionTurn[];
  /** 正文总字符数（用户 + 助手）。 */
  chars: number;
  /** 记录到的工具调用总数。 */
  toolCount: number;
};

/** 消息正文：字符串，或 `[{ type: 'text', text }]`。 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.flatMap((block) => {
    if (!block || typeof block !== 'object') return [];
    const record = block as Record<string, unknown>;
    // 非文本块（图片、被清空的工具占位）不产生空行：它们在对话里的位置不重要。
    return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
  });
  return parts.join('\n');
}

function timestampOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 把会话消息折成轮次。
 *
 * 一条用户消息开一轮；它的助手正文并进这一轮。连续的用户消息（重发、编辑后重发）并进
 * 同一轮，直到出现助手正文为止。没有用户消息在前面时（会话开头就是助手输出），也开一轮
 * 但不编号为「问」——否则那段内容会整段消失。
 *
 * `notice`（界面提示、命令结果）不是对话：不折进来。它们在 UI 上属于状态行，读会话的人
 * 关心的是「谁说了什么」。
 */
export function turnsOf(messages: readonly ProjectionMessage[] | undefined): SessionTurn[] {
  const turns: SessionTurn[] = [];
  let current: SessionTurn | null = null;
  let userOrdinals = 0;
  const start = (): SessionTurn => {
    const turn: SessionTurn = { number: turns.length + 1, inputs: [], answer: '', tools: [], userOrdinals: [] };
    turns.push(turn);
    return turn;
  };
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role;
    if (role === 'user') {
      const text = messageText(message.content).trim();
      if (!current || current.answer) current = start();
      userOrdinals += 1;
      current.userOrdinals.push(userOrdinals);
      if (text) current.inputs.push(text);
      current.askedAt = timestampOf(message.sentAt) ?? current.askedAt;
      continue;
    }
    if (role === 'assistant') {
      const text = messageText(message.content).trim();
      if (!current) current = start();
      if (text) current.answer = current.answer ? `${current.answer}\n${text}` : text;
      current.answeredAt = timestampOf(message.finishedAt) ?? current.answeredAt;
      continue;
    }
  }
  // 只有时间、没有正文的轮次（用户按了回车又撤回这类）不占位置。
  return turns.filter((turn) => turn.inputs.length > 0 || turn.answer);
}

/**
 * 把工具调用折回轮次。
 *
 * 找不到对应轮次时（那条用户消息被折成空轮次丢掉了）挂到最近的前一轮，而不是丢掉：
 * 「这次调用发生在第几轮」有误差还算能读，「这次调用不见了」是错。
 */
function attachToolCalls(turns: SessionTurn[], calls: readonly PluginHistoricalToolCall[] | undefined): number {
  if (!calls?.length || !turns.length) return 0;
  const byOrdinal = new Map<number, SessionTurn>();
  for (const turn of turns) {
    for (const ordinal of turn.userOrdinals) byOrdinal.set(ordinal, turn);
  }
  const ordinals = [...byOrdinal.keys()].sort((a, b) => a - b);
  let attached = 0;
  for (const call of calls) {
    let owner: SessionTurn | undefined;
    if (call.afterUserMessages <= 0) owner = turns[0];
    else owner = byOrdinal.get(call.afterUserMessages);
    if (!owner) {
      for (const ordinal of ordinals) {
        if (ordinal > call.afterUserMessages) break;
        owner = byOrdinal.get(ordinal);
      }
    }
    if (!owner) owner = turns[turns.length - 1];
    owner.tools.push({
      name: call.name,
      ...(call.input ? { input: call.input } : {}),
      ...(call.result ? { result: call.result } : {}),
      ...(call.isError ? { isError: true } : {}),
      ...(typeof call.durationMs === 'number' ? { durationMs: call.durationMs } : {}),
    });
    attached += 1;
  }
  return attached;
}

export function projectSession(session: PluginHistoricalSession): SessionProjection {
  const turns = turnsOf(session.messages as readonly ProjectionMessage[] | undefined);
  // 只跑过工具、没有留下正文的会话（全被压缩删掉之类）也要能看工具调用：给它一个空轮次
  // 当容器，否则「有工具记录」会被折成「没有这条会话的任何内容」。
  if (turns.length === 0 && session.toolCalls?.length) {
    turns.push({ number: 1, inputs: [], answer: '', tools: [], userOrdinals: [] });
  }
  const toolCount = attachToolCalls(turns, session.toolCalls);
  let chars = 0;
  for (const turn of turns) {
    chars += turn.answer.length;
    for (const input of turn.inputs) chars += input.length;
  }
  return {
    id: session.id,
    title: session.title,
    cwd: session.cwd ?? '',
    ...(session.createdAt ? { createdAt: session.createdAt } : {}),
    updatedAt: session.updatedAt,
    turnState: session.turnState,
    turns,
    chars,
    toolCount,
  };
}

export function clip(text: string, limit: number): string {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** 单行化：索引与命中行都只占一行，换行会把它们撑成一段。 */
function oneLine(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.round(number), min), max);
}

/** `MM-DD HH:mm`：会话可能是几天前的，只给时分看不出是哪一天。 */
function stamp(iso: string | undefined): string {
  if (!iso) return '时间不明';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '时间不明';
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 「多久以前」：这条会话是刚聊完的、还是上周的，比日期更直观。 */
export function sinceLabel(iso: string | undefined, now = Date.now()): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return '时间不明';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s 前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m 前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h 前`;
  return `${Math.floor(hours / 24)}d 前`;
}

const STATE_LABELS: Record<string, string> = {
  running: '上一轮还没跑完',
  completed: '上一轮正常结束',
  aborted: '上一轮被中止',
  error: '上一轮出错',
};

function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state;
}

/** 字符数的口语写法：几万字直接给数字，读的人还得自己数位。 */
function charLabel(chars: number): string {
  if (chars < 1_000) return `${chars} 字`;
  if (chars < 10_000) return `${(chars / 1_000).toFixed(1)}k 字`;
  return `${Math.round(chars / 1_000)}k 字`;
}

function toolCountLabel(count: number): string {
  return count > 0 ? ` · 工具 ${count} 次` : '';
}

/**
 * 一次工具调用压成一行：`[第3轮 · 工具] read_file · 128ms · ok → 结果是…`。
 *
 * 结果只留一行开头：这一行的作用是「认出这是哪次调用」，读结果要调 `view: "tools"`。
 * 参数同理——真正的参数在那一档里给结构化的一段。
 */
function toolLine(turnNumber: number, call: SessionToolCall, options: { resultChars?: number } = {}): string {
  const resultChars = options.resultChars ?? 120;
  const status = call.isError ? '错误' : 'ok';
  const duration = typeof call.durationMs === 'number' ? ` · ${durationLabel(call.durationMs)}` : '';
  const head = `[第${turnNumber}轮 · 工具] ${call.name}${duration} · ${status}`;
  const result = call.result ? clip(oneLine(call.result), resultChars) : '（没有结果记录）';
  return `${head} → ${result}`;
}

function durationLabel(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1_000)).padStart(2, '0')}s`;
}

/**
 * 状态视图：这条会话是什么、停在哪、最后一轮说了什么。
 *
 * 默认视图，也是最便宜的一档：不带全文，只给「要不要继续读」需要的信息。
 */
export function renderStatus(session: SessionProjection, options: { excerpt?: number } = {}): string {
  const excerpt = clampInt(options.excerpt, 120, 2_000, 400);
  const lines = [
    `会话 ${session.id}${session.title ? `「${session.title}」` : ''}`,
    `状态：${stateLabel(session.turnState)} · ${session.turns.length} 轮 · 正文 ${charLabel(session.chars)}${toolCountLabel(session.toolCount)}`,
    `最后落盘：${stamp(session.updatedAt)}（${sinceLabel(session.updatedAt)}）`,
    `目录：${session.cwd || '未知'}`,
  ];
  if (session.createdAt) lines.push(`创建：${stamp(session.createdAt)}`);
  const latest = session.turns.at(-1);
  if (!latest) {
    lines.push('', '这条会话还没有任何对话内容。');
    return lines.join('\n');
  }
  lines.push('', `—— 最后一轮（第 ${latest.number} 轮）——`);
  const asked = latest.inputs.join('\n').trim();
  if (asked) lines.push(`[用户] ${clip(oneLine(asked), excerpt)}`);
  lines.push(`[助手] ${latest.answer ? clip(latest.answer, excerpt * 3) : '（这一轮没有正文）'}`);
  for (const line of latest.tools.slice(0, 5)) lines.push(toolLine(latest.number, line, { resultChars: 160 }));
  if (latest.tools.length > 5) lines.push(`（这一轮还有 ${latest.tools.length - 5} 次工具调用，用 view: "tools" 看）`);
  if (session.turns.length > 1) {
    lines.push(
      '',
      '往后读：`view: "turns"`（每轮一行，先定位第几轮）→ `view: "transcript"`（正文，可配 last_turns / max_chars）→ `view: "tools"`（工具调用的参数与结果，可配 turn / limit）→ `view: "grep"`（搜关键词）。',
    );
  }
  return lines.join('\n');
}

/**
 * 轮次索引：每轮一行（时间、问答各一句），用来定位「第几轮」。
 *
 * 这是「读对话」的入口而不是它的替代：先在这里找到目标轮次，再取正文，避免为了找一句话
 * 把整段对话读进来。
 */
export function renderTurnIndex(
  session: SessionProjection,
  options: { limit?: unknown } = {},
): string {
  if (!session.turns.length) return `会话 ${session.id} 还没有任何一轮对话。`;
  const limit = clampInt(options.limit, 1, MAX_TURN_INDEX_LIMIT, DEFAULT_TURN_INDEX_LIMIT);
  const shown = session.turns.slice(-limit);
  const first = session.turns.length - shown.length + 1;
  const lines = [
    `会话 ${session.id}${session.title ? `「${clip(session.title, 60)}」` : ''} · 共 ${session.turns.length} 轮` +
      ` · ${stateLabel(session.turnState)} · 最后落盘 ${stamp(session.updatedAt)}` +
      (first > 1 ? `（只列最近 ${shown.length} 轮）` : ''),
  ];
  for (const turn of shown) {
    const askedAt = turn.askedAt ? stamp(new Date(turn.askedAt).toISOString()) : '—';
    lines.push(
      `  ${turn.number} · ${askedAt} · 问 ${turn.inputs.length} 条 · 答 ${turn.answer.length} 字${turn.tools.length > 0 ? ` · 工具 ${turn.tools.length} 次` : ''}`,
    );
    const question = turn.inputs.join(' ');
    if (question) lines.push(`      问：${clip(oneLine(question), 90)}`);
    if (turn.answer) lines.push(`      答：${clip(oneLine(turn.answer), 110)}`);
  }
  return lines.join('\n');
}

export type TranscriptOptions = {
  /** 取最近几轮，默认 1。 */
  lastTurns?: unknown;
  /** 是否带上投进去的用户消息，默认 true。 */
  includeUser?: unknown;
  /** 这次输出的总字符预算，默认 8000（约 4k token）。 */
  maxChars?: unknown;
};

/**
 * 对话正文：只有用户说了什么、助手回了什么。
 *
 * 预算按字符算而不是按轮数算：一次输出的成本对调用方来说是唯一重要的东西，而「一轮
 * 有多长」完全不可预测（一句话和一份报告都是「一轮」）。
 */
export function renderTranscript(session: SessionProjection, options: TranscriptOptions = {}): string {
  const total = session.turns.length;
  if (!total) return `会话 ${session.id} 还没有任何一轮对话。`;
  const lastTurns = clampInt(options.lastTurns, 1, Math.min(MAX_TURN_INDEX_LIMIT, total), 1);
  const includeUser = options.includeUser !== false;
  const budget = clampInt(options.maxChars, MIN_BLOCK_CHARS, MAX_TRANSCRIPT_CHARS, DEFAULT_TRANSCRIPT_CHARS);
  const selected = session.turns.slice(Math.max(0, total - lastTurns));
  const first = total - selected.length + 1;

  const headerFor = (count: number): string => {
    const header = [
      `会话 ${session.id}${session.title ? `「${clip(session.title, 60)}」` : ''} · 共 ${total} 轮 · 显示第 ${first}–${first + count - 1} 轮`,
    ];
    const omitted = selected.length - count;
    if (omitted > 0) {
      header.push(`（${omitted} 轮更早的对话没放进来：超出 ${budget} 字符预算。用 view: "turns" 定位后再调大 max_chars）`);
    }
    return header.join('\n');
  };

  // 从最新往回装，装不下就停：预算不够时丢掉的是最早的轮次，不是最新的结论。
  const blocksNewestFirst: string[] = [];
  let used = 0;
  for (let index = selected.length - 1; index >= 0; index--) {
    const count = blocksNewestFirst.length + 1;
    const remaining = budget - used - headerFor(count).length - count * 2;
    if (remaining <= 0 || (blocksNewestFirst.length > 0 && remaining < MIN_BLOCK_CHARS)) break;
    const block = renderTurnBlock(selected[index]!, {
      number: first + index,
      includeUser,
      capacity: Math.min(remaining, PER_MESSAGE_CHARS),
    });
    if (!block) break;
    blocksNewestFirst.push(block);
    used += block.length;
  }
  const blocks = blocksNewestFirst.reverse();
  return [headerFor(blocks.length), ...blocks].join('\n\n');
}

function renderTurnBlock(
  turn: SessionTurn,
  options: { number: number; includeUser: boolean; capacity: number },
): string | null {
  if (options.capacity <= 0) return null;
  const heading = `—— 第 ${options.number} 轮 ——`;
  const asked = options.includeUser ? turn.inputs.join('\n') : '';
  const body = turn.answer || '（这一轮没有正文）';
  const fixed = [heading, ...(asked ? ['[用户] '] : []), '[助手] '].join('\n');
  const remaining = Math.max(0, options.capacity - fixed.length);
  const question = asked ? fitText(asked, Math.min(1_500, Math.floor(remaining / 3))) : '';
  const parts = [heading];
  if (asked) parts.push(`[用户] ${question}`);
  parts.push(`[助手] ${fitText(body, remaining - question.length)}`);
  // 工具调用跟在正文后面：正文说的是「结论」，工具是「怎么得到的」。预算按行算，
  // 每一行固定截断——真要看结果正文用 `view: "tools"`。
  let left = options.capacity - (heading.length + question.length + parts.at(-1)!.length);
  for (const call of turn.tools) {
    if (left < MIN_TOOL_LINE_CHARS) break;
    const line = `[工具] ${toolDetailLine(call, { inputChars: 120, resultChars: 100 })}`;
    parts.push(fitText(line, Math.min(line.length, left)));
    left -= Math.min(line.length, left) + 1;
  }
  return parts.join('\n');
}

/** 一行工具细节：`read_file · {"file_path":"a.ts"} · 128ms · ok → 结果开头…`。 */
function toolDetailLine(call: SessionToolCall, options: { inputChars: number; resultChars: number }): string {
  const segments = [call.name];
  if (call.input) segments.push(clip(oneLine(call.input), options.inputChars));
  if (typeof call.durationMs === 'number') segments.push(durationLabel(call.durationMs));
  segments.push(call.isError ? '错误' : 'ok');
  const head = segments.join(' · ');
  return call.result ? `${head} → ${clip(oneLine(call.result), options.resultChars)}` : `${head} → （没有结果记录）`;
}

/** 与 clip 不同，这里的省略号也计入硬字符预算。 */
function fitText(text: string, capacity: number): string {
  if (capacity <= 0) return '';
  return text.length <= capacity ? text : `${text.slice(0, capacity - 1)}…`;
}

/**
 * 在对话里搜关键词，只回命中那一行。
 *
 * 存在的理由就是省上下文：想知道「它在哪说过这个报错」，用 `renderTranscript` 得先把
 * 整段对话读进来自己找，而这里只回几行。
 */
export function grepSession(
  session: SessionProjection,
  options: { pattern: RegExp; maxMatches?: unknown; includeUser?: unknown },
): string {
  // 带 g / y 的正则在 test() 上是有状态的（lastIndex），逐行匹配会漏行。
  const pattern = new RegExp(options.pattern.source, options.pattern.flags.replace(/[gy]/g, ''));
  const maxMatches = clampInt(options.maxMatches, 1, 30, 8);
  const includeUser = options.includeUser !== false;
  const hits: string[] = [];
  let total = 0;
  for (const turn of session.turns) {
    const sources = [
      ...(includeUser ? turn.inputs.map((text) => ({ role: '用户', text })) : []),
      { role: '助手', text: turn.answer },
      // 工具调用也搜：报错原话、路径、命令通常只出现在参数或结果里，不搜就得先逐轮翻。
      ...turn.tools.map((call) => ({ role: `工具 ${call.name}`, text: [call.input, call.result].filter(Boolean).join('\n') })),
    ];
    for (const source of sources) {
      if (!source.text) continue;
      for (const line of source.text.split('\n')) {
        if (!pattern.test(line)) continue;
        total += 1;
        if (hits.length < maxMatches) hits.push(`  [第${turn.number}轮 · ${source.role}] ${excerpt(line, pattern)}`);
      }
    }
  }
  if (total === 0) {
    return `会话 ${session.id} 的 ${session.turns.length} 轮对话里没有命中「${pattern.source}」。`;
  }
  const lines = [`会话 ${session.id} · ${session.turns.length} 轮 · 命中 ${total} 处`];
  lines.push(...hits);
  if (total > hits.length) lines.push(`（只列前 ${hits.length} 处；调大 max_matches 或多给几个更窄的词）`);
  return lines.join('\n');
}

/** 命中行：截一段上下文，命中词两侧各留一些，行太长也不至于整段灌进来。 */
function excerpt(line: string, pattern: RegExp): string {
  const text = oneLine(line);
  const hit = text.search(pattern);
  if (hit < 0) return clip(text, 160);
  const start = Math.max(0, hit - 60);
  const end = Math.min(text.length, hit + 100);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export const DEFAULT_TOOL_CALL_LIMIT = 8;
export const MAX_TOOL_CALL_LIMIT = 40;
export const DEFAULT_TOOL_RESULT_CHARS = 600;
export const MAX_TOOL_RESULT_CHARS = 4_000;
export const DEFAULT_TOOL_INPUT_CHARS = 400;

export type ToolCallsViewOptions = {
  /** 只看某一轮（1 起，与 `view: "turns"` 的编号一致）。 */
  turn?: unknown;
  /** 最多列几次调用（从最新往回），默认 8，最多 40。 */
  limit?: unknown;
  /** 每次调用的结果最多留多少字符，默认 600，最多 4000。 */
  maxChars?: unknown;
};

/**
 * 工具调用视图：谁、带什么参数、拿到什么结果。
 *
 * 这是「这条会话到底是怎么干的」那一档：正文只说结论，工具调用才是过程。每一条三行
 * （抬头 / 参数 / 结果），结果按预算截断——它是最容易把上下文灌满的一段。
 */
export function renderToolCalls(session: SessionProjection, options: ToolCallsViewOptions = {}): string {
  const calls = session.turns.flatMap((turn) => turn.tools.map((call) => ({ turn: turn.number, call })));
  if (calls.length === 0) {
    return `会话 ${session.id} 没有记录到工具调用（这条会话可能没跑过工具，或宿主没提供工具投影）。`;
  }
  const turnFilter = Number(options.turn);
  const filtered =
    Number.isInteger(turnFilter) && turnFilter > 0 ? calls.filter((entry) => entry.turn === turnFilter) : calls;
  if (filtered.length === 0) {
    return `会话 ${session.id} 的第 ${turnFilter} 轮没有工具调用（共 ${calls.length} 次，分布在 ${session.turns.length} 轮里）。`;
  }
  const limit = clampInt(options.limit, 1, MAX_TOOL_CALL_LIMIT, DEFAULT_TOOL_CALL_LIMIT);
  const resultChars = clampInt(options.maxChars, 120, MAX_TOOL_RESULT_CHARS, DEFAULT_TOOL_RESULT_CHARS);
  const shown = filtered.slice(-limit);
  const header =
    `会话 ${session.id}${session.title ? `「${clip(session.title, 60)}」` : ''} · ${calls.length} 次工具调用` +
    `（${turnFilter > 0 ? `第 ${turnFilter} 轮` : `${session.turns.length} 轮里`}）` +
    (shown.length < filtered.length ? ` · 只列最近 ${shown.length} 次` : '');
  const blocks = shown.map(({ turn, call }) => {
    const status = call.isError ? '错误' : 'ok';
    const duration = typeof call.durationMs === 'number' ? ` · ${durationLabel(call.durationMs)}` : '';
    const input = call.input ? clip(call.input, DEFAULT_TOOL_INPUT_CHARS) : '（没有参数）';
    const result = call.result ? clip(call.result, resultChars) : '（没有结果记录：还没跑完，或结果已被压缩删掉）';
    return [
      `—— 第 ${turn} 轮 · ${call.name} · ${status}${duration} ——`,
      `  in:  ${input}`,
      `  out: ${result}`,
    ].join('\n');
  });
  return [header, ...blocks].join('\n\n');
}

/** 找不到 id 时的列表：一行一条，够调用方挑一条再读。 */
export function renderSessionList(
  sessions: readonly SessionProjection[],
  options: { limit?: unknown } = {},
): string {
  if (!sessions.length) return '没有读到任何已落盘会话。';
  const limit = clampInt(options.limit, 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT);
  const shown = sessions.slice(0, limit);
  const lines = [`最近落盘的 ${shown.length} 条会话（按更新时间倒序）：`];
  for (const session of shown) {
    lines.push(
      `  ${session.id} · ${stamp(session.updatedAt)}（${sinceLabel(session.updatedAt)}） · ${session.turns.length} 轮 · ${clip(session.title || '（无标题）', 40)}`,
    );
  }
  if (sessions.length > shown.length) lines.push(`（还有 ${sessions.length - shown.length} 条更早的没有列出）`);
  lines.push('', '读其中一条：`session_inspect({ session_id: "<id>", view: "turns" })`。');
  return lines.join('\n');
}
