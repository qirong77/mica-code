import type { MicaUiCommandStatus, MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import { comparableText } from '@packages/mica-common/promptText.js';
import { describeRequestError } from '@packages/mica-agent/core/retry.js';

export type TurnNotice = Extract<MicaUiConversationMessage, { role: 'notice' }>;

/** Title used by the retry hint; one slot per turn, updated in place. */
export const TURN_RETRY_NOTICE_COMMAND = '/retry';
/** Title used by the final failure hint. */
export const TURN_ERROR_NOTICE_COMMAND = '/error';

type NoticeEntry = { message: TurnNotice; after: number };

/** `TurnNoticeLog.snapshot()` 的产物：能原样塞回 `restoreSnapshot()` 的一份副本。 */
export type TurnNoticeLogSnapshot = ReadonlyArray<{ message: TurnNotice; after: number }>;

export type NoticeUpsertOptions = {
  /** 「同一个 command 只留最新一条」，并把新的放回当前位置。 */
  replace?: boolean;
  /**
   * 就地改写最后一条同 command 的 notice，位置与前后的锚点都不动。
   *
   * 走这条路的是「同一条提示换了状态」：重试中 → 重试成功。它描述的还是同一件事，
   * 期间已经提交的正文不该把它挤到下面去（那会读成「先失败后成功」的两条记录）。
   */
  inPlace?: boolean;
};

/**
 * 压缩这类「重写上下文」的操作会顺手撤掉的过程回执：请求级重试的结果、长回复摘要。
 *
 * 它们说的是「刚才那次操作怎样」，不是对话内容；摘要也只是某一轮回复的派生结果——
 * 压缩之后原回复可能已经折进 checkpoint，再留着摘要卡只会把对话顶掉。
 * 生成中的摘要（`running`）不在这里：它还没有结果可清，收尾时照旧落成一张新卡。
 * 压缩自己的回执不在这里：它由插件带 `replace` 写（同一个 command 只留最新一条），
 * 这次的回执因此替换掉上一次，而不是被这里清空。
 */
export function isProcessReceipt(notice: TurnNotice): boolean {
  if (notice.command === TURN_RETRY_NOTICE_COMMAND) return true;
  return notice.variant === 'digest' && notice.status !== 'running';
}

/**
 * Notices that live in the session's `conversationMessages` (retry hints, turn
 * failures, command results) but never in the provider history.
 *
 * Each notice remembers how many committed conversation messages preceded it
 * (`after`), so a later save can put it back where it belongs. Without that,
 * notices are only appended after the whole transcript and an old `/error`
 * ends up below conversations that happened long after it. Notices are dropped
 * wholesale when the history is rewritten (compact), matching the CLI.
 */
export class TurnNoticeLog {
  private entries: NoticeEntry[] = [];
  private readonly base: () => MicaUiConversationMessage[];

  constructor(base: () => MicaUiConversationMessage[]) {
    this.base = base;
  }

  get size(): number {
    return this.entries.length;
  }

  /**
   * Rebuilds the log from a persisted session. `after` is inferred from each
   * notice's position: the number of user/assistant messages in front of it.
   */
  restore(conversationMessages: unknown): void {
    this.entries = [];
    if (!Array.isArray(conversationMessages)) return;
    let after = 0;
    for (const value of conversationMessages) {
      if (!value || typeof value !== 'object') continue;
      const message = value as Record<string, unknown>;
      if (message.role === 'notice') {
        const notice = toNotice(message);
        if (notice) this.entries.push({ after, message: notice });
        continue;
      }
      if (message.role === 'user' || message.role === 'assistant') after += 1;
    }
  }

  append(message: TurnNotice): void {
    this.entries.push({ after: this.base().length, message });
  }

  /**
   * Updates the last notice in place when it belongs to the same turn and slot.
   *
   * `replace` 把「同一个 command 只留最新一条」的范围扩大到整份记录：状态型 notice
   * （压缩到多大、同步到第几页）描述的是「现在怎样」，留着几小时前的旧结论只会把对话
   * 顶掉，而事件型 notice（命令输出）必须逐条留痕，所以这件事由调用方声明。
   */
  upsert(message: TurnNotice, options: NoticeUpsertOptions = {}): void {
    if (options.inPlace && message.command) {
      const index = this.entries.findLastIndex((entry) => entry.message.command === message.command);
      if (index >= 0) {
        this.entries[index] = { ...this.entries[index], message };
        return;
      }
    }
    // A progress notice (status=running) is updated wherever it sits: /commit
    // and /compact walk from running to success and must not leave two rows.
    const runningIndex = message.command ? findLastRunningIndex(this.entries, message.command) : -1;
    if (runningIndex >= 0) {
      this.entries[runningIndex] = { ...this.entries[runningIndex], message };
      return;
    }
    if (options.replace && message.command) {
      // 撤掉旧的、把新的放回当前位置：状态是「现在怎样」，留旧位置等于把最新结论埋进
      // 用户已经滚过去的那段对话里。
      this.entries = this.entries.filter((entry) => entry.message.command !== message.command);
    }
    const after = this.base().length;
    const last = this.entries.at(-1);
    if (last && last.after === after && last.message.command && last.message.command === message.command) {
      last.message = message;
      return;
    }
    this.entries.push({ after, message });
  }

  clear(): void {
    this.entries = [];
  }

  /**
   * 撤掉旧的过程回执（见 `isProcessReceipt`），返回撤掉的条数。
   *
   * 由压缩在真正落盘前调用：先清场，再由插件在 `afterApply` 里写下这次压缩的回执。
   * 回执靠 `replace` 替换上一次，不在清场范围；两者合在同一次落盘里。
   */
  dropProcessReceipts(): number {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => !isProcessReceipt(entry.message));
    return before - this.entries.length;
  }

  /**
   * 一份可回滚的副本（含每条 notice 的锚点）。
   *
   * 压缩这类「一次调用要么整体生效、要么什么都没发生」的宿主能力用它：事务窗口里发的
   * 通知先只进日志，等提交失败就把日志退回到这里，磁盘上不会留下「压没成、提示却留着」。
   */
  snapshot(): TurnNoticeLogSnapshot {
    return this.entries.map((entry) => ({ after: entry.after, message: entry.message }));
  }

  restoreSnapshot(snapshot: TurnNoticeLogSnapshot): void {
    this.entries = snapshot.map((entry) => ({ after: entry.after, message: entry.message }));
  }

  /**
   * Provider-derived conversation with the notices threaded back into place.
   * `extra` are messages that complete the current turn but are not in the
   * provider history yet (the in-flight user prompt): they belong before every
   * notice created for that turn, so their count shifts those anchors.
   */
  compose(extra: MicaUiConversationMessage[] = []): MicaUiConversationMessage[] {
    const original = this.base();
    const base = extra.length > 0 ? [...original, ...extra] : original;
    if (this.entries.length === 0) return base;
    const result: MicaUiConversationMessage[] = [];
    let cursor = 0;
    for (const entry of this.entries) {
      const anchor = entry.after >= original.length ? entry.after + extra.length : entry.after;
      const at = Math.min(Math.max(anchor, cursor), base.length);
      for (let index = cursor; index < at; index += 1) result.push(base[index]);
      result.push(entry.message);
      cursor = at;
    }
    for (let index = cursor; index < base.length; index += 1) result.push(base[index]);
    return result;
  }
}

/**
 * 插件提交的轮次里，会话记录该显示「为什么跑这一轮」而不是整段提示词。
 *
 * 本轮跑完之后用户消息进了 provider 历史（原文很长），而 `extra` 里那条是要展示的
 * 版本。直接在末尾追加会变成两条用户消息、顺序也反了（回答在前）。所以这里把原文
 * 那条就地换成展示版本、再丢掉末尾的副本——位置、顺序与 notice 锚点都不动。
 *
 * 原文对不上（历史被改写、消息已被删）时返回原数组：宁可多一条消息，也不要改错。
 */
export function mergeInFlightUserMessage(
  messages: MicaUiConversationMessage[],
  inFlight: { message: MicaUiConversationMessage; rawContent: unknown },
): MicaUiConversationMessage[] {
  const pendingIndex = messages.lastIndexOf(inFlight.message);
  if (pendingIndex < 0) return messages;
  const rawKey = promptKey(inFlight.rawContent);
  if (!rawKey) return messages;
  const rawIndex = messages.findLastIndex(
    (entry, index) => index !== pendingIndex && entry.role === 'user' && promptKey(entry.content) === rawKey,
  );
  if (rawIndex < 0) return messages;
  const next = [...messages];
  // 落盘那条已经显示的就是本轮（compact 改写过的占位版本也算）：只丢掉末尾的副本，
  // 不拿 in-flight 的原图覆盖它——否则一次本地清理的结果会被下一次保存顶回去。
  const displayKey = promptKey(inFlight.message.content);
  if (!displayKey || promptKey(messages[rawIndex].content) !== displayKey) {
    next[rawIndex] = inFlight.message;
  }
  next.splice(pendingIndex, 1);
  return next;
}

/**
 * 同一段输入在 provider 历史与 `RuntimeInput` 里的形态并不一致（字符串 vs 文本块数组），
 * 落盘之后还可能被改写：compact 把图片块换成 `[image omitted during compact]` 占位文本，
 * 原文就不再逐字相等。按原文比较会让这里找不到本轮那条用户消息，于是末尾那条展示副本
 * 留下不合并 —— 会话里多出一条用户气泡（重开 APP 读回 conversationMessages 时最明显）。
 *
 * 所以用共享的媒体剥离归一化（`comparableText`）比正文；只有纯媒体消息归一化后是空串，
 * 退回用引用的图片路径当身份（`[Image](路径)` 文本块在 compact 之后仍然保留）。
 */
const IMAGE_REF_RE = /\[Image\]\(([^)]+)\)/g;

function promptKey(value: unknown): string {
  const text = contentText(value);
  if (!text) return '';
  const body = comparableText(text);
  if (body) return body;
  const refs = [...text.matchAll(IMAGE_REF_RE)].map((match) => match[1]!.trim());
  return refs.length > 0 ? `[media] ${refs.join(' ')}` : '';
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .map((part) =>
      part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : '',
    )
    .join('')
    .trim();
}

export function createRetryNotice(error: unknown, attempt: number, maxAttempts: number, delayMs: number): TurnNotice {
  const seconds = Math.max(1, Math.ceil(delayMs / 1000));
  return {
    role: 'notice',
    content: [
      `请求暂时失败，将在 ${seconds}s 后自动重试（第 ${attempt}/${maxAttempts} 次）`,
      `错误：${describeRequestError(error)}`,
    ].join('\n'),
    variant: 'error',
    command: TURN_RETRY_NOTICE_COMMAND,
  };
}

export function createTurnErrorNotice(error: unknown): TurnNotice {
  return {
    role: 'notice',
    content: `请求失败: ${describeRequestError(error)}`,
    variant: 'error',
    command: TURN_ERROR_NOTICE_COMMAND,
  };
}

/**
 * 同一条重试提示的「已恢复」版本：次数与错误原因原样留着，把「在等下一次」换成结论。
 *
 * 它和 `createRetryNotice` 共用一个 command，所以是同一行 notice 换了个状态，不是新的一条
 * ——重试成功之后，那条红字描述的事情已经过去了，留着红条会让成功的回合看起来是失败的。
 */
export function createRetryRecoveredNotice(error: unknown, attempt: number, maxAttempts: number): TurnNotice {
  return {
    role: 'notice',
    content: [`重试成功（第 ${attempt}/${maxAttempts} 次）`, `错误：${describeRequestError(error)}`].join('\n'),
    variant: 'success',
    command: TURN_RETRY_NOTICE_COMMAND,
  };
}

/**
 * 重试用完仍然失败：把「将在 Ns 后重试」那条就地改成结论。
 *
 * 次数与最后一次失败原因写在同一条里 —— 再单起一条 `/error` 会读成两件事
 * （先重试、后失败），看不出这是同一段请求的最后一次结果。
 */
export function createRetryFailedNotice(error: unknown, retries: number, maxRetries: number): TurnNotice {
  const tried = retries > 0 ? `已重试 ${retries}/${maxRetries} 次` : '未重试';
  return {
    role: 'notice',
    content: [`请求失败（${tried}）`, `错误：${describeRequestError(error)}`].join('\n'),
    variant: 'error',
    command: TURN_RETRY_NOTICE_COMMAND,
  };
}

/**
 * 写入一条会话 notice 的完整动作：先落盘，再推给正在看的客户端。
 *
 * 插件命令的 notice 与执行器的重试提示走同一条路，宿主只回答「存到哪」「推给谁」。
 * 顺序不能反：客户端拿到的是「已经记下来的这一条」，它断线重连时读到的必须是同一份。
 */
export function publishTurnNotice(
  log: TurnNoticeLog,
  notice: TurnNotice,
  host: {
    /** 把整份 notice 记录写进会话快照。 */
    save: (messages: MicaUiConversationMessage[]) => void;
    /** 常驻宿主才有：把这一条推给已连着的客户端。 */
    onNotice?: (notice: TurnNotice, options: { replace?: boolean; noticeIndex: number }) => void;
  },
  upsert: NoticeUpsertOptions = {},
  extra: MicaUiConversationMessage[] = [],
): void {
  log.upsert(notice, upsert);
  const messages = log.compose(extra);
  host.save(messages);
  const noticeIndex = messages.filter((message) => message.role === 'notice').indexOf(notice);
  host.onNotice?.(notice, { ...(upsert.replace ? { replace: true } : {}), noticeIndex });
}

/** 常驻宿主把一条已记录的 notice 推给已连着的客户端；`mica exec` 没有这一半。 */
export type TurnNoticePush = (notice: TurnNotice, options: { replace?: boolean; noticeIndex: number }) => void;

/**
 * 会话 notice 的唯一发布点。
 *
 * 平时就是「先落盘，再推给客户端」。`transaction` 是「一次调用必须整体生效」的宿主能力
 * （轮次之外的压缩）用的窗口：里面发的通知只进日志——不落盘、不推送——由调用方自己那次
 * 保存把它们一起写下去；失败就把这几条从日志里撤掉，磁盘上不会留下「压没成、提示却留着」。
 * 成功也不用单独推送：宿主在压缩落地后发 `historyReplaced`，客户端重载到的记录里已经有它。
 */
export type TurnNoticePublisher = {
  show(
    notice: TurnNotice,
    options?: NoticeUpsertOptions,
    extra?: MicaUiConversationMessage[],
  ): void;
  /**
   * 把 `task` 里发布的通知暂存到日志里：成功时不额外落盘（调用方那次保存带上），
   * 失败时连同这些通知一起退回。窗口可以嵌套，每一层只撤自己加的那几条。
   * 返回的撤销函数用于处理异步保存失败。
   */
  transaction(task: () => void): () => void;
};

export function createTurnNoticePublisher(host: {
  log: () => TurnNoticeLog;
  save: (messages: MicaUiConversationMessage[]) => void;
  onNotice?: TurnNoticePush;
}): TurnNoticePublisher {
  let depth = 0;
  return {
    show(notice, options = {}, extra = []) {
      const log = host.log();
      if (depth) {
        log.upsert(notice, options);
        return;
      }
      const before = log.snapshot();
      publishTurnNotice(
        log,
        notice,
        {
          save(messages) {
            try {
              host.save(messages);
            } catch (error) {
              log.restoreSnapshot(before);
              throw error;
            }
          },
          onNotice: host.onNotice,
        },
        options,
        extra,
      );
    },
    transaction(task) {
      const log = host.log();
      // 每一层都留一份自己的基线：内层失败只撤它自己加的那几条，外层的通知照旧。
      const before = log.snapshot();
      depth += 1;
      try {
        task();
        const staged = new Set(log.snapshot().map((entry) => entry.message));
        // A failed asynchronous commit must not discard later independent notices.
        return () => log.restoreSnapshot([...before, ...log.snapshot().filter((entry) => !staged.has(entry.message))]);
      } catch (error) {
        // 这次调用整体没发生：它顺带写的通知也一并撤掉，别在对话里留一条只属于它的提示。
        log.restoreSnapshot(before);
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
}

/** Same field whitelist as SessionController's conversation sanitizer. */
function toNotice(value: Record<string, unknown>): TurnNotice | null {
  const content = value.content;
  if (typeof content !== 'string' || content.length === 0) return null;
  const notice: TurnNotice = { role: 'notice', content };
  if (typeof value.displayContent === 'string') notice.displayContent = value.displayContent;
  if (typeof value.title === 'string' && value.title.trim()) notice.title = value.title.trim();
  if (isNoticeVariant(value.variant)) notice.variant = value.variant;
  if (typeof value.command === 'string') notice.command = value.command;
  if (isNoticeStatus(value.status)) notice.status = value.status;
  return notice;
}

function isNoticeVariant(value: unknown): value is NonNullable<TurnNotice['variant']> {
  return (
    value === 'commit' ||
    value === 'config' ||
    value === 'compact' ||
    value === 'digest' ||
    value === 'error' ||
    value === 'success'
  );
}

function isNoticeStatus(value: unknown): value is MicaUiCommandStatus {
  return value === 'running' || value === 'success' || value === 'warning' || value === 'error' || value === 'info';
}

function findLastRunningIndex(entries: NoticeEntry[], command: string): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const message = entries[index].message;
    if (message.command === command && message.status === 'running') return index;
  }
  return -1;
}
