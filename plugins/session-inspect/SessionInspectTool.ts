import type { PluginHistoricalSession } from '@packages/mica-plugin/index.js';
import { MicaTool, type ToolExecuteCallbacks, type ToolInput } from '@packages/mica-tools/index.js';
import {
  MAX_LIST_LIMIT,
  clip,
  grepSession,
  projectSession,
  renderSessionList,
  renderStatus,
  renderToolCalls,
  renderTranscript,
  renderTurnIndex,
} from './views.js';

/**
 * `session_inspect`：按会话 id 读**任意一条已落盘会话**的内容。
 *
 * 与 `subagent_inspect` 的分工是这条工具存在的理由：
 * - `subagent_inspect` 看的是「我派出去 / 接管过的」会话，能看实时转录与工具输出；
 * - `session_inspect` 看的是「盘上任意一条」，只读、不接管、不起进程，只有正文与元信息。
 * 所以它不需要先 drive 一遍就能回答「那条会话最后几轮说了什么」。
 *
 * 数据来自 `ctx.historicalSessions`：宿主对持久化会话的只读投影，本地 SQLite 与云端
 * Session Service 同一份形状。插件不接触存储实现；工具调用（参数与结果）来自同一份投影的
 * `toolCalls`，在宿主侧按预算截断过。要完整过程、实时进度或接管继续干才走 subagent 那条链路。
 *
 * 五档视图按成本排：状态 → 轮次索引 → 命中行 → 正文 → 工具调用。不给 id 时列最近落盘的会话，
 * 这是「忘了 id」时唯一的入口。
 */
const VIEWS = ['status', 'turns', 'grep', 'transcript', 'tools'] as const;
type View = (typeof VIEWS)[number];

/** 读一条会话的两件事：按 id 取、列最近的。 */
export type SessionSource = {
  get(id: string): Promise<PluginHistoricalSession | null>;
  listRecent(limit: number): Promise<PluginHistoricalSession[]>;
};

export class SessionInspectTool extends MicaTool {
  constructor(private readonly sessions: SessionSource) {
    super(
      'session_inspect',
      [
        '按会话 id（可只给唯一前缀）读一条**已落盘**会话的内容：状态、轮次索引、命中行、正文、工具调用。',
        '只读：不驱动、不接管、不起进程、不改任何东西，本地 SQLite 与会话服务（云端）同一份只读投影。',
        '按成本从低到高用：`status`（默认，这条会话是什么、停在哪、最后一轮说了什么）→ `turns`（每轮一行，先定位第几轮）→ `grep`（在对话与工具调用里搜词，只回命中行）→ `transcript`（正文，用 last_turns / max_chars 控制大小）→ `tools`（这一轮 / 最近几次工具调用的参数与结果，用 turn / limit / max_chars 控制大小）。',
        '工具调用是可读投影而不是原始转录：参数与结果都在宿主侧按预算截断（单次调用参数约 1.2k 字、结果约 4k 字），要看完整过程、实时进度或接管继续干，用 `subagent_inspect` / `subagent_drive`（那条路会起进程）。',
        '不给 session_id 时列出最近落盘的会话（一行一条），用来找 id。',
      ].join(''),
      {
        type: 'object',
        properties: {
          session_id: {
            type: 'string',
            description: '会话 id，或它的唯一前缀。省略时列出最近落盘的会话。',
          },
          view: {
            type: 'string',
            enum: [...VIEWS],
            description:
              'status（默认）状态 / turns 每轮一行 / grep 命中行 / transcript 正文 / tools 工具调用的参数与结果',
          },
          limit: {
            type: 'integer',
            description: `turns 列最近几轮（默认 10，最多 20）；tools 列最近几次调用（默认 8，最多 40）；不给 session_id 时是最多列几条会话（默认 10，最多 ${MAX_LIST_LIMIT}）`,
          },
          last_turns: { type: 'integer', description: 'transcript：取最近几轮，默认 1，最多 20' },
          include_user: { type: 'boolean', description: 'transcript / grep：是否带上用户消息，默认 true' },
          max_chars: { type: 'integer', description: 'transcript：这次输出的字符预算，默认 8000，最多 60000' },
          pattern: { type: 'string', description: 'grep：正则（区分大小写）。' },
          max_matches: { type: 'integer', description: 'grep：最多列几处命中，默认 8，最多 30' },
          turn: { type: 'integer', description: 'tools：只看第几轮（1 起，与 view: "turns" 的编号一致）' },
        },
        required: [],
      },
      // 只读且彼此独立：同一条消息里读几条会话没有副作用。
      { readOnly: true, parallelSafe: true },
    );
  }

  async execute(input: ToolInput, _callbacks?: ToolExecuteCallbacks): Promise<string> {
    const view: View = VIEWS.includes(input.view as View) ? (input.view as View) : 'status';
    const raw = typeof input.session_id === 'string' ? input.session_id.trim() : '';
    if (!raw) return this.listRecent(input);

    const resolved = await this.resolve(raw);
    if (!resolved.session) {
      const lines = [`找不到会话：${raw}`];
      if (resolved.matches.length > 1) {
        lines.push('这个前缀对上不止一条，给长一点的 id：');
        for (const match of resolved.matches.slice(0, 5)) {
          lines.push(`  ${match.id} · ${clip(match.title || '（无标题）', 40)}`);
        }
      } else {
        lines.push('可能 id 记错了，或不在这台机器能看到的持久化记录里。');
        lines.push('不带 session_id 调一次可以看最近落盘的会话。');
      }
      return lines.join('\n');
    }

    const session = projectSession(resolved.session);
    if (view === 'turns') return renderTurnIndex(session, { limit: input.limit });
    if (view === 'transcript') {
      return renderTranscript(session, {
        lastTurns: input.last_turns,
        includeUser: input.include_user,
        maxChars: input.max_chars,
      });
    }
    if (view === 'tools') {
      return renderToolCalls(session, { turn: input.turn, limit: input.limit, maxChars: input.max_chars });
    }
    if (view === 'grep') {
      const pattern = this.patternOf(input.pattern);
      if (!pattern) {
        return 'grep 要给 pattern（正则，区分大小写）。想看某几轮的完整内容用 view: "transcript"；看工具调用用 view: "tools"。';
      }
      return grepSession(session, {
        pattern,
        maxMatches: input.max_matches,
        includeUser: input.include_user,
      });
    }
    return renderStatus(session);
  }

  onToolUseDisplayText(input: ToolInput): string {
    const id = typeof input.session_id === 'string' ? input.session_id.trim() : '';
    const view = typeof input.view === 'string' && input.view ? input.view : 'status';
    if (!id) return 'session inspect 最近会话';
    return `session inspect ${view} ${clip(id, 10)}`;
  }

  /** 前缀是模型最爱省的写法：先精确取，再在最近会话里找唯一前缀。 */
  private async resolve(raw: string): Promise<{ session: PluginHistoricalSession | null; matches: PluginHistoricalSession[] }> {
    const exact = await this.sessions.get(raw);
    if (exact) return { session: exact, matches: [] };
    const recent = await this.sessions.listRecent(MAX_LIST_LIMIT);
    const matches = recent.filter((session) => session.id.startsWith(raw));
    return { session: matches.length === 1 ? matches[0]! : null, matches };
  }

  private async listRecent(input: ToolInput): Promise<string> {
    const sessions = await this.sessions.listRecent(MAX_LIST_LIMIT);
    return renderSessionList(sessions.map(projectSession), { limit: input.limit });
  }

  /** 非法正则不抛错：这是调用方写错了，回一句能改的说法比失败更有用。 */
  private patternOf(value: unknown): RegExp | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
      return new RegExp(value);
    } catch {
      return null;
    }
  }
}
