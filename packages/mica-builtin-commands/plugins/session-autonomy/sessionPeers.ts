import {
  listLocalSessionPresence,
  listSessionTurnLeases,
  type LocalSessionPresence,
  type SessionTurnLeaseInfo,
} from '@packages/mica-session/index.js';
import type { CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import { resolve } from 'node:path';

export type SessionPeerDeps = {
  services: CommandRuntimeServices;
  /** 本机在场记录（会话宿主拿到运行租约时自己登记）；测试注入用，默认读 `$MICA_HOME/live/peers`。 */
  listLocalPresence?: () => LocalSessionPresence[];
  /** 本地 turn lease：只用来报失效租约；云模式恒为空。 */
  listTurnLeases?: () => SessionTurnLeaseInfo[];
  /** 当前进程 pid；测试注入用，默认 process.pid。 */
  selfPid?: number;
  /** 当前会话工作目录；测试注入用，默认 process.cwd()（app-server 每轮 chdir 到会话 cwd）。 */
  currentCwd?: () => string | undefined;
};

/**
 * 本机一个正在执行的会话轮次（本机在场记录）。
 *
 * 只看本机事实，不查云端：别的机器上的会话不会出现在这里。
 * 本地与云模式走同一条路——登记由持有运行租约的进程自己做，本地 SQLite 在云模式下不可用也不影响。
 */
export type LocalPeer = LocalSessionPresence;

export type PeerSnapshot = {
  currentSessionId: string;
  currentCwd: string | undefined;
  currentPid: number;
  /** 当前会话自己（按 pid 或会话 id 对号）。 */
  self: LocalPeer | undefined;
  /** 本机所有正在执行的会话轮次（含本会话）。 */
  running: LocalPeer[];
  stale: SessionTurnLeaseInfo[];
  /**
   * 与本会话同一工作目录的其它本机会话。
   *
   * 这一项是「工作区不是本会话独占」的唯一判据：`git status` 里看不到作者，能证明
   * 还有别的手在改同一批文件的，只有本机还活着的这些会话。
   */
  sameCwd: LocalPeer[];
};

function safeProcessCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

export function readPeerSnapshot(deps: SessionPeerDeps): PeerSnapshot {
  const currentSessionId = deps.services.getCurrentAgentSessionId?.() ?? '';
  const currentPid = deps.selfPid ?? process.pid;
  const leases = (deps.listTurnLeases ?? listSessionTurnLeases)();
  // 在场记录是登记那一刻的快照：标题在那之后才自动生成（或登记方还是旧版本）时记录里没有标题。
  // 本地租约行上带着会话库里已保存的标题，读的时候顺手补齐，不为此多查一次库/不查云端。
  const leaseTitle = new Map<string, string>();
  for (const lease of leases) {
    const title = lease.title?.trim();
    if (title) leaseTitle.set(lease.sessionId, title);
  }
  const running = (deps.listLocalPresence ?? listLocalSessionPresence)().map((peer) => {
    if (peer.title?.trim()) return peer;
    const title = leaseTitle.get(peer.sessionId);
    return title ? { ...peer, title } : peer;
  });
  const stale = leases.filter((lease) => !lease.alive);
  const isSelf = (peer: LocalPeer): boolean =>
    peer.pid === currentPid || (Boolean(currentSessionId) && peer.sessionId === currentSessionId);
  const self = running.find(isSelf);
  const currentCwd = self?.cwd ?? deps.currentCwd?.() ?? safeProcessCwd();
  const sameCwd = currentCwd
    ? running.filter((peer) => !isSelf(peer) && sameWorkspacePath(peer.cwd, currentCwd))
    : [];
  return { currentSessionId, currentCwd, currentPid, self, running, stale, sameCwd };
}

export function sameWorkspacePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  try {
    return resolve(left) === resolve(right);
  } catch {
    return left === right;
  }
}

/** 给 prompt 段落用的一行摘要；`session_peers` 里有完整版，这里只留判据。 */
export function formatSameCwdPeer(peer: LocalPeer, now = Date.now()): string {
  const title = peer.title?.trim() || '(标题未读到)';
  const started = Date.parse(peer.startedAt);
  let progress: string;
  if (!Number.isFinite(started)) {
    progress = '本轮开始时间未知';
  } else {
    const minutes = Math.floor(Math.max(0, now - started) / 60_000);
    progress =
      minutes < 1
        ? '本轮刚刚开始'
        : minutes < 60
          ? `本轮已跑 ${minutes} 分钟`
          : `本轮已跑 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
  }
  return `- ${peer.sessionId} · ${title} · ${progress}`;
}
