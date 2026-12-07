import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';
import { MicaTool, type ToolExecuteCallbacks, type ToolInput } from '@packages/mica-tools/index.js';
import type { CommandAgent, CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import {
  listRecentSessions,
  readSessionWrites,
  type RecentSession,
  type SessionTurnLeaseInfo,
} from '@packages/mica-session/index.js';
import { readPeerSnapshot, type CloudPeerSession, type SessionPeerDeps } from './sessionPeers.js';

export type SessionToolDeps = SessionPeerDeps & {
  /** 最近结束的会话枚举；测试注入用，默认读取本地 SQLite 元数据。 */
  listRecentSessions?: (sinceMs: number) => RecentSession[];
  /** 进程描述；测试注入用，默认 `ps -o command=`。 */
  describeProcess?: (pid: number) => string | undefined;
  /** 批量进程描述；默认用一次 `ps` 查询全部租约。 */
  describeProcesses?: (pids: number[]) => Map<number, string>;
  /** 某个会话本轮写过的文件；测试注入用，默认读取本地 SQLite 写入记录。 */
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

function formatElapsed(startedAt: string): string {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return '时间未知';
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

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export class ToolSessionPeers extends MicaTool {
  icon = '👥';

  constructor(private readonly deps: SessionToolDeps) {
    super(
      'session_peers',
      [
        '列出当前正在运行的 Mica 实例（其他窗口/终端里的 TUI、mica exec、desktop 的 app-server 进程）。',
        '同一工作目录的并发会话还会列出它本轮写过的文件——`git status` / `git diff` 不记录作者，判断一批未提交改动属于谁只能靠这里。',
        '文件内容与预期不符、改动突然消失、或要确认有没有别的会话在同一个仓库工作时，先调用它再动手，不要凭「本轮开始时工作区是干净的」推断归属。',
        '只读，不修改任何东西。注意：只列出正在执行 turn 的实例，空闲实例不会改动文件，因此不在列表中。',
        '默认只列正在运行的实例；传 hours 后额外列出最近 N 小时内结束的会话（已释放 turn lease，仍可能刚改过工作区），0 表示不列。',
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
    let cloud: CloudPeerSession[] | undefined;
    let cloudError: unknown;
    const readCloud =
      hours === 0 && this.deps.listCloudRunning
        ? this.deps.listCloudRunning
        : this.deps.listCloudSessions ?? this.deps.listCloudRunning;
    if (readCloud) {
      try {
        cloud = await readCloud();
        if (hours === 0) this.deps.cloudRunning = cloud;
        else this.deps.cloudSessions = cloud;
      } catch (error) {
        cloudError = error;
        cloud = hours === 0 ? this.deps.cloudRunning ?? this.deps.cloudSessions : this.deps.cloudSessions;
      }
    }
    const { currentSessionId, running, stale } = snapshot;
    const processDescriptions =
      running.length === 0
        ? new Map<number, string>()
        : (this.deps.describeProcesses ?? describeProcessesCommand)(running.map((lease) => lease.pid));
    // Same working directory is the interesting case: that is the instance most
    // likely to touch the files this session is editing.
    const sameCwd = (lease: SessionTurnLeaseInfo): boolean =>
      snapshot.sameCwd.some((peer) => peer.sessionId === lease.sessionId);

    const header =
      running.length === 0
        ? cloud === undefined
          ? '当前没有正在运行的 Mica 会话（按本地 SQLite turn lease 的持有进程是否存活判定）。'
          : '本机没有正在运行的 Mica 进程；以下云端租约单独列出。'
        : `正在运行的 Mica 会话：${running.length} 个（按本地 turn lease 持有进程是否存活判定）`;
    const lines: string[] = [header];

    running.forEach((lease, index) => {
      const isSelf = Boolean(currentSessionId) && lease.sessionId === currentSessionId;
      const command = processDescriptions.get(lease.pid) ?? this.deps.describeProcess?.(lease.pid);
      const marker = isSelf ? '（本会话）' : sameCwd(lease) ? '（与本会话同一工作目录）' : '';
      lines.push('', `${index + 1}. ${lease.sessionId}${marker}`);
      lines.push(`   pid: ${lease.pid}${command ? ` · ${truncate(command, 100)}` : ''}`);
      lines.push(`   标题: ${lease.title ?? '(未读到)'}`);
      lines.push(`   cwd: ${lease.cwd ?? '(未读到)'}`);
      const meta = [
        lease.model ? `model ${lease.model}` : '',
        lease.turnState ? `turnState ${lease.turnState}` : '',
        `本轮${formatElapsed(lease.startedAt)}（自 ${lease.startedAt || '未知'}）`,
      ].filter(Boolean);
      lines.push(`   ${meta.join(' · ')}`);
      if (!isSelf && sameCwd(lease)) {
        const written = this.peerWrites(lease);
        if (written) lines.push(`   ${written}`);
      }
    });

    if (running.length > 0) {
      const others = running.filter((lease) => lease.sessionId !== currentSessionId);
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
          .map((lease) => `${lease.sessionId}(pid ${lease.pid})`)
          .join(', ')}`,
      );
    }

    if (cloud !== undefined) {
      // A local lease can also appear in the cloud projection. It is still one
      // computer and one session; only list the cloud block for remote peers we
      // have not already reported from local SQLite.
      const localIds = new Set(running.map((lease) => lease.sessionId));
      if (currentSessionId) localIds.add(currentSessionId);
      const remoteRunning = cloud.filter(
        (session) => session.running && !localIds.has(session.sessionId),
      );
      lines.push(
        '',
        remoteRunning.length === 0
          ? '云端没有其它正在持有租约的会话（服务端 running 投影，不代表本机进程）。'
          : `云端正在持有租约的其它会话：${remoteRunning.length} 个（服务端投影；机器可能不是本机，不能据此认定本地进程）`,
      );
      remoteRunning.forEach((session, index) => this.appendCloudSession(lines, session, index));
    }
    if (cloudError) {
      lines.push(
        '',
        `云端会话状态暂时不可用：${cloudError instanceof Error ? cloudError.message : '请求失败'}（以下云端条目可能是上次成功查询的缓存）`,
      );
    }

    if (hours > 0) {
      // Running sessions already have their own block and a leftover lease is
      // reported above: what is new here is "ended recently, still warm".
      const busy = new Set(running.map((lease) => lease.sessionId));
      if (currentSessionId) busy.add(currentSessionId);
      const listRecent =
        this.deps.listRecentSessions ?? ((sinceMs: number) => listRecentSessions({ since: sinceMs, limit: 5000 }));
      const since = Date.now() - hours * HOUR_MS;
      const ended = listRecent(since).filter((session) => !busy.has(session.sessionId));
      const cloudRecent = (cloud ?? [])
        .filter((session) => !session.running && session.sessionId !== currentSessionId && !busy.has(session.sessionId))
        .filter((session) => (session.updatedAt ?? session.createdAt ?? 0) >= since);
      lines.push(
        '',
        ended.length + cloudRecent.length === 0
          ? `最近 ${hours} 小时内没有已结束或最近更新且当前空闲的其他会话。`
          : `最近 ${hours} 小时内已结束或最近更新且当前空闲的会话：${ended.length + cloudRecent.length} 个（云端条目按最后更新时间且 running=false 判断）`,
      );
      ended.forEach((session, index) => {
        lines.push('', `${index + 1}. ${session.sessionId}`);
        lines.push(`   标题: ${session.title ?? '(未读到)'}`);
        lines.push(`   cwd: ${session.cwd ?? '(未读到)'}`);
        const meta = [
          session.turnState ? `turnState ${session.turnState}` : '',
          session.model ? `model ${session.model}` : '',
          `最后写入${formatAgo(session.updatedAt ?? session.writtenAt)}`,
        ].filter(Boolean);
        lines.push(`   ${meta.join(' · ')}`);
      });
      cloudRecent.forEach((session, index) => this.appendCloudSession(lines, session, ended.length + index));
    }
    return lines.join('\n');
  }

  private appendCloudSession(lines: string[], session: CloudPeerSession, index: number): void {
    lines.push('', `${index + 1}. ${session.sessionId}（${session.running ? '云端运行会话' : '云端最近更新会话'}）`);
    lines.push(`   标题: ${session.title ?? '(未读到)'}`);
    lines.push(`   cwd: ${session.cwd ?? '(未读到)'}`);
    lines.push(`   running ${session.running ? 'true' : 'false'} · 最后更新时间 ${session.updatedAt ? new Date(session.updatedAt).toISOString() : '(未读到)'}`);
    if (session.originMachineId) lines.push(`   创建机器: ${session.originMachineId}（不是当前租约持有机器）`);
  }

  /**
   * 这个会话本轮写过哪些文件。
   *
   * 只对同一工作目录的并发会话有用：那正是「同一批文件被另一只手改过」的场景。
   * 台账来自工具层的写入记录，`run_shell` 里的重定向不在其中，所以它只当证据之一。
   */
  private peerWrites(lease: SessionTurnLeaseInfo): string | undefined {
    const read = this.deps.listSessionWrites ?? ((sessionId: string) => readSessionWrites(sessionId));
    let records: { path: string; at: string }[];
    try {
      records = read(lease.sessionId);
    } catch {
      return undefined;
    }
    const since = Date.parse(lease.startedAt);
    const seen = new Set<string>();
    const files: string[] = [];
    for (const record of records) {
      const at = Date.parse(record.at);
      if (Number.isFinite(since) && Number.isFinite(at) && at < since) continue;
      const rel = lease.cwd ? relative(lease.cwd, record.path) : record.path;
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

function describeProcessesCommand(pids: number[]): Map<number, string> {
  const unique = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (unique.length === 0) return new Map();
  try {
    const result = spawnSync(
      'ps',
      ['-o', 'pid=,command=', '-p', unique.join(',')],
      { encoding: 'utf8', timeout: 1500 },
    );
    const descriptions = new Map<number, string>();
    for (const line of result.stdout?.split('\n') ?? []) {
      const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const command = match[2]?.trim();
      if (Number.isSafeInteger(pid) && command) descriptions.set(pid, command);
    }
    return descriptions;
  } catch {
    return new Map();
  }
}
