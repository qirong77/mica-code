import { listSessionTurnLeases, type SessionTurnLeaseInfo } from '@packages/mica-session/index.js';
import type { CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import { resolve } from 'node:path';

export type SessionPeerDeps = {
  services: CommandRuntimeServices;
  /** 运行中会话枚举；测试注入用，默认读取本地 SQLite 的 turn lease。 */
  listTurnLeases?: () => SessionTurnLeaseInfo[];
  /** 云模式的会话列表；`running` 是服务端租约投影，不是本机进程。 */
  listCloudSessions?: () => Promise<CloudPeerSession[]>;
  /** 轻量租约索引；后台 prompt 提醒只读这一项，不扫描完整会话目录。 */
  listCloudRunning?: () => Promise<CloudPeerSession[]>;
  /** 最近一次异步云端查询的结果，供同步渲染主动并发提醒。 */
  cloudSessions?: CloudPeerSession[];
  cloudRunning?: CloudPeerSession[];
};

export type CloudPeerSession = {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: number;
  createdAt?: number;
  running: boolean;
  /** 创建机器，不能用它推断当前租约在哪台机器。 */
  originMachineId?: string;
};

export type PeerSnapshot = {
  currentSessionId: string;
  running: SessionTurnLeaseInfo[];
  stale: SessionTurnLeaseInfo[];
  selfLease: SessionTurnLeaseInfo | undefined;
  /**
   * 与本会话同一工作目录、且仍在跑的其它会话。
   *
   * 这一项是「工作区不是本会话独占」的唯一判据：`git status` 里看不到作者，能证明
   * 还有别的手在改同一批文件的，只有这些活着的租约。
   */
  sameCwd: SessionTurnLeaseInfo[];
};

export function readPeerSnapshot(deps: SessionPeerDeps): PeerSnapshot {
  const currentSessionId = deps.services.getCurrentAgentSessionId?.() ?? '';
  const leases = (deps.listTurnLeases ?? listSessionTurnLeases)();
  const running = leases.filter((lease) => lease.alive);
  const stale = leases.filter((lease) => !lease.alive);
  const selfLease = running.find((lease) => Boolean(currentSessionId) && lease.sessionId === currentSessionId);
  const sameCwd = selfLease?.cwd
    ? running.filter(
        (lease) =>
          lease.sessionId !== selfLease.sessionId &&
          sameWorkspacePath(lease.cwd, selfLease.cwd),
      )
    : [];
  return { currentSessionId, running, stale, selfLease, sameCwd };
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
export function formatSameCwdPeer(lease: SessionTurnLeaseInfo, now = Date.now()): string {
  const started = Date.parse(lease.startedAt);
  const elapsed = Number.isFinite(started) ? Math.max(0, now - started) : 0;
  const minutes = Math.floor(elapsed / 60_000);
  const since = !Number.isFinite(started)
    ? '起步时间未知'
    : minutes < 1
      ? '本轮刚刚开始'
      : minutes < 60
        ? `本轮已跑 ${minutes} 分钟`
        : `本轮已跑 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
  const title = lease.title?.trim() || '(标题未读到)';
  return `- ${lease.sessionId} · ${title} · ${since}`;
}
