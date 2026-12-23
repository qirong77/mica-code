import { relative } from 'node:path';
import { MicaTool, type ToolExecuteCallbacks, type ToolInput } from '@packages/mica-tools/index.js';
import type { CommandAgent, CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import {
  cloudSessionEnabled,
  listRecentSessions,
  readSessionWrites,
  type RecentSession,
} from '@packages/mica-session/index.js';
import { readPeerSnapshot, type LocalPeer, type SessionPeerDeps } from './sessionPeers.js';

export type SessionToolDeps = SessionPeerDeps & {
  /** 最近结束的会话枚举；测试注入用，默认按后端读取（本地 SQLite / 云模式会话服务）。 */
  listRecentSessions?: (sinceMs: number) => RecentSession[] | Promise<RecentSession[]>;
  /** 某个会话本轮写过的文件；测试注入用，默认读取本地 SQLite 写入记录（云模式为空）。 */
  listSessionWrites?: (sessionId: string) => { path: string; at: string }[];
};

/** `hours` 的上限：超过一个月的窗口对排查「谁动过工作区」没有意义。 */
const MAX_HOURS = 24 * 30;
const HOUR_MS = 60 * 60 * 1000;
/** 一行里最多列几个文件；再多对判断归属没用，只是噪音。 */
const MAX_WRITES_SHOWN = 8;

type CallerAgent = Pick<CommandAgent, 'taskOwnerId' | 'getSnapshot' | 'config' | 'role'>;

function callerAgent(callbacks?: ToolExecuteCallbacks): CallerAgent | undefined {
  const context = callbacks?.context;
  if (!context || typeof context !== 'object') return undefined;
  // Subagent tool contexts carry a taskId (see PluginSubagentHost); session tools must
  // never be driven from a subagent, even if the subagent shares the parent's
  // tool registry. The primaryAgentOnly filter already hides them, this is a
  // defense-in-depth guard.
  if ((context as { taskId?: unknown }).taskId !== undefined) return undefined;
  const agent = (context as { agent?: unknown }).agent;
  if (!agent || typeof agent !== 'object') return undefined;
  return agent as CallerAgent;
}

function ownerKeyOf(agent: CallerAgent | undefined): string | undefined {
  const key = agent?.taskOwnerId;
  return typeof key === 'string' && key.length > 0 ? key : undefined;
}

function isActiveAgent(services: CommandRuntimeServices, agent: CallerAgent | undefined): boolean {
  const active = services.getCurrentAgent?.();
  return Boolean(agent && active && ownerKeyOf(agent) === ownerKeyOf(active as unknown as CallerAgent));
}

function notAvailable(message: string): string {
  return `session 工具只能在交互式主会话中使用（${message}）`;
}

function formatElapsed(startedAt: string | undefined): string {
  const started = Date.parse(startedAt ?? '');
  if (!Number.isFinite(started)) return '运行时间未知';
  const elapsed = Date.now() - started;
  if (elapsed < 60_000) return '刚刚开始';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `已运行 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `已运行 ${hours} 小时 ${minutes % 60} 分`;
  return `已运行 ${Math.floor(hours / 24)} 天`;
}

function formatAgo(timestamp: string | undefined): string {
  const parsed = Date.parse(timestamp ?? '');
  if (!Number.isFinite(parsed)) return '时间未知';
  const elapsed = Date.now() - parsed;
  if (elapsed < 60_000) return '刚刚';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function readHours(input: ToolInput): number {
  const raw = input.hours;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.min(MAX_HOURS, Math.max(0, Math.floor(raw)));
}

export class ToolSessionPeers extends MicaTool {
  icon = '👥';

  constructor(private readonly deps: SessionToolDeps) {
    super(
      'session_peers',
      [
        '列出本机正在运行的 Mica 会话（其他窗口/终端里的 TUI、mica exec、desktop 的 app-server 进程）。与 `mica peers` 命令读同一份本机记录。',
        '正在运行的会话只做本机检测：会话宿主拿到运行租约时自己登记本机在场记录（`$MICA_HOME/live/peers`），不查询云端；其它机器上的会话不会出现在这里。',
        '同一工作目录的并发会话还会列出它本轮写过的文件——`git status` / `git diff` 不记录作者，判断一批未提交改动属于谁只能靠这里（写入台账只在本地模式可用）。',
        '文件内容与预期不符、改动突然消失、或要确认有没有别的会话在同一个仓库工作时，先调用它再动手，不要凭「本轮开始时工作区是干净的」推断归属。',
        '只读，不修改任何东西。只列出正在执行 turn 的会话：空闲实例不持有运行租约，因此不在列表中。',
        '默认只列正在运行的会话；传 hours 后额外列出最近 N 小时内结束的会话（本地模式读本地 SQLite，云模式读会话服务、只留本机写的会话；已释放 turn lease，仍可能刚改过工作区），0 表示不列。',
      ].join(' '),
      {
        type: 'object',
        properties: {
          hours: {
            type: 'number',
            description: '额外列出最近 N 小时内结束（不再持有 turn lease）的会话；默认 0 表示不列。',
          },
        },
        additionalProperties: false,
      },
      { readOnly: true },
    );
  }

  async execute(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<string> {
    const agent = callerAgent(callbacks);
    if (!isActiveAgent(this.deps.services, agent)) return notAvailable('未找到当前 agent');
    const snapshot = readPeerSnapshot(this.deps);
    const hours = readHours(input);
    const { running, stale } = snapshot;
    // Same working directory is the interesting case: that is the instance most
    // likely to touch the files this session is editing.
    const sameCwd = (peer: LocalPeer): boolean => snapshot.sameCwd.includes(peer);

    const header =
      running.length === 0
        ? '本机没有正在运行的 Mica 会话（按本机在场记录判定，不查询云端）。'
        : `本机正在运行的 Mica 会话：${running.length} 个（按本机在场记录判定，不查询云端）`;
    const lines: string[] = [header];

    running.forEach((peer, index) => {
      const isSelf = peer === snapshot.self;
      const marker = isSelf ? '（本会话）' : sameCwd(peer) ? '（与本会话同一工作目录）' : '';
      // 标题放首行：只报 id 的话，判断「谁在改」时还得再查一次会话正文。
      lines.push('', `${index + 1}. ${peer.title?.trim() || '(标题未读到)'}${marker} · ${peer.sessionId}`);
      lines.push(`   pid: ${peer.pid}`);
      lines.push(`   cwd: ${peer.cwd ?? '(未读到)'}`);
      const meta = [
        peer.model ? `model ${peer.model}` : '',
        peer.role ? `role ${peer.role}` : '',
        `本轮${formatElapsed(peer.startedAt)}`,
      ].filter(Boolean);
      lines.push(`   ${meta.join(' · ')}`);
      if (!isSelf && sameCwd(peer)) {
        const written = this.peerWrites(peer);
        if (written) lines.push(`   ${written}`);
      }
    });

    if (running.length > 0) {
      const others = running.filter((peer) => peer !== snapshot.self);
      if (others.length === 0) lines.push('', '除本会话外，没有其他 Mica 会话在运行。');
    }
    if (snapshot.sameCwd.length > 0) {
      lines.push(
        '',
        '注意：上面标了「与本会话同一工作目录」的会话会改同一批文件。`git status` / `git diff` 不记录作者，' +
          '因此「本轮开始时工作区是干净的」推不出「现在的改动都是我的」；不属于本会话的改动只能报告，不能回滚或还原。',
      );
    }
    if (stale.length > 0) {
      lines.push(
        '',
        `另有 ${stale.length} 个失效 turn lease（持有进程已退出，当前无人写入）: ${stale
          .map((lease) => (lease.title?.trim() ? `${lease.title.trim()}(${lease.sessionId}, pid ${lease.pid})` : `${lease.sessionId}(pid ${lease.pid})`))
          .join(', ')}`,
      );
    }

    if (hours > 0) {
      // Running sessions already have their own block and a leftover lease is
      // reported above: what is new here is "ended recently, still warm".
      const busy = new Set(running.map((peer) => peer.sessionId));
      if (snapshot.currentSessionId) busy.add(snapshot.currentSessionId);
      const listRecent =
        this.deps.listRecentSessions ?? ((sinceMs: number) => listRecentSessions({ since: sinceMs, limit: 5000 }));
      const since = Date.now() - hours * HOUR_MS;
      // 本地模式读本地 SQLite，云模式读会话服务（本地会话库在云模式下不存在）：两种模式各自
      // 只有一个事实来源，读不到时如实说明，不能报「最近窗口内没有会话」。
      const source = cloudSessionEnabled() ? '会话服务记录，仅本机' : '本地 SQLite 记录';
      let ended: RecentSession[] | undefined;
      try {
        ended = (await listRecent(since)).filter((session) => !busy.has(session.sessionId));
      } catch (error) {
        lines.push(
          '',
          `读取最近 ${hours} 小时内结束的会话失败（${source}）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (ended) {
        lines.push(
          '',
          ended.length === 0
            ? `最近 ${hours} 小时内没有已结束或最近更新且当前空闲的其他会话（${source}）。`
            : `最近 ${hours} 小时内已结束或最近更新且当前空闲的会话：${ended.length} 个（${source}）`,
        );
        ended.forEach((session, index) => {
          lines.push('', `${index + 1}. ${session.title?.trim() || '(未读到)'} · ${session.sessionId}`);
          lines.push(`   cwd: ${session.cwd ?? '(未读到)'}`);
          const meta = [
            session.turnState ? `turnState ${session.turnState}` : '',
            session.model ? `model ${session.model}` : '',
            `最后写入${formatAgo(session.updatedAt ?? session.writtenAt)}`,
          ].filter(Boolean);
          lines.push(`   ${meta.join(' · ')}`);
        });
      }
    }
    return lines.join('\n');
  }

  /**
   * 这个会话本轮写过哪些文件。
   *
   * 只对同一工作目录的并发会话有用：那正是「同一批文件被另一只手改过」的场景。
   * 台账来自工具层的写入记录（本地 SQLite），`run_shell` 里的重定向不在其中，所以它只当证据之一。
   */
  private peerWrites(peer: LocalPeer): string | undefined {
    const read = this.deps.listSessionWrites ?? ((sessionId: string) => readSessionWrites(sessionId));
    let records: { path: string; at: string }[];
    try {
      records = read(peer.sessionId);
    } catch {
      return undefined;
    }
    const since = Date.parse(peer.startedAt);
    const seen = new Set<string>();
    const files: string[] = [];
    for (const record of records) {
      const at = Date.parse(record.at);
      if (Number.isFinite(since) && Number.isFinite(at) && at < since) continue;
      const rel = peer.cwd ? relative(peer.cwd, record.path) : record.path;
      const label = rel && !rel.startsWith('..') ? rel : record.path;
      if (seen.has(label)) continue;
      seen.add(label);
      files.push(label);
    }
    if (files.length === 0) return undefined;
    const head = files.slice(0, MAX_WRITES_SHOWN);
    const rest = files.length - head.length;
    return `本轮写过的文件: ${head.join(', ')}${rest > 0 ? ` (+${rest})` : ''}`;
  }

  onToolUseDisplayText(): string {
    return '查看运行中的 Mica 会话';
  }
}
