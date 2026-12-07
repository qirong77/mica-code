import type { PluginContext } from '@packages/mica-plugin/index.js';
import { commandHostToken } from '@packages/mica-builtin-commands/commandHost.js';
import type { CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import { CloudSessionClient, cloudSessionEnabled } from '@packages/mica-session/index.js';
import { logger } from '@packages/mica-diagnostics/index.js';
import { ToolSessionPeers } from './SessionAutonomyTools.js';
import {
  formatSameCwdPeer,
  readPeerSnapshot,
  sameWorkspacePath,
  type CloudPeerSession,
  type SessionPeerDeps,
} from './sessionPeers.js';
import { installSessionWriteTracking } from './sessionWriteTracking.js';

/**
 * 同一个工作目录上还有别的会话在跑时的提醒。
 *
 * 这一段是**宿主主动**给的，不靠模型「怀疑了才去查」：真实事故里模型非常确信那些改动
 * 是自己的子代理写的，从头到尾没查过一次 `session_peers`。只写判断依据，不写教条。
 */
export function buildConcurrencyNotice(deps: SessionPeerDeps): string {
  const snapshot = readPeerSnapshot(deps);
  const localIds = new Set(snapshot.running.map((lease) => lease.sessionId));
  if (snapshot.currentSessionId) localIds.add(snapshot.currentSessionId);
  const cloud = deps.cloudRunning ?? deps.cloudSessions ?? [];
  const currentCloud = cloud.find((session) => session.sessionId === snapshot.currentSessionId);
  let currentCwd = snapshot.selfLease?.cwd ?? currentCloud?.cwd;
  if (!currentCwd && snapshot.currentSessionId) {
    try {
      currentCwd = deps.services.getCurrentSessionController?.()?.load?.(snapshot.currentSessionId)?.cwd;
    } catch {
      // A stale/unavailable local snapshot must not fabricate a workspace match.
    }
  }
  const remoteRunning = cloud.filter(
    (session) => session.running && !localIds.has(session.sessionId),
  );
  const relevantRemote = currentCwd
    ? remoteRunning.filter(
        (session) => !session.cwd || sameWorkspacePath(session.cwd, currentCwd),
      )
    : remoteRunning;
  if (snapshot.sameCwd.length === 0 && relevantRemote.length === 0) return '';
  const peers = [
    ...snapshot.sameCwd.map((lease) => formatSameCwdPeer(lease)),
    ...relevantRemote.map(
      (session) =>
        `- ${session.sessionId} · ${session.title?.trim() || '(仅轻量租约索引)'} · 云端租约${
          session.cwd ? ` · cwd ${session.cwd}` : '（cwd 未返回）'
        }`,
    ),
  ].join('\n');
  return `# 并发会话

此外还有 ${snapshot.sameCwd.length + relevantRemote.length} 个 Mica 会话正在跑：
${peers}

本机同目录会话会直接改同一批文件；云端租约的机器可能不是本机。\`git status\` / \`git diff\` 不记录作者，所以：
- 「本轮开始时 \`git status\` 是干净的」推不出「现在的改动都是我的或我子代理的」；
- 不确定归属就调 \`session_peers\`，它会列出每个并发会话本轮写过的文件；
- 不属于本次任务的改动只能报告（说清哪几处、疑似来自哪条会话），不能回滚、还原、重排或格式化整份文件。`;
}

export default function setupSessionAutonomy(ctx: PluginContext): void {
  const host = ctx.services.get(commandHostToken);
  if (!host) throw new Error('session-autonomy requires the builtin command host');
  const services: CommandRuntimeServices = host.services;
  const cloudClient = cloudSessionEnabled() ? new CloudSessionClient() : null;
  const deps: SessionPeerDeps = {
    services,
    ...(cloudClient
      ? {
          listCloudSessions: createCloudPeerReader((limit, cursor) => cloudClient.list(limit, cursor)),
          listCloudRunning: createCloudRunningReader(() => cloudClient.running()),
        }
      : {}),
  };

  if (deps.listCloudRunning && ctx.background) {
    const refresh = async () => {
      try {
        deps.cloudRunning = await deps.listCloudRunning!();
      } catch {
        // The interactive tool reports the live error. The synchronous prompt
        // renderer keeps the last successful projection instead.
      }
    };
    const cloudRefresh = ctx.background.register({
      id: 'cloud-session-peers',
      // Prompt context only needs running leases. The full session catalog is
      // fetched on demand by the session_peers tool.
      every: 15_000,
      immediate: true,
      run: refresh,
    });
    ctx.onDispose(() => cloudRefresh.dispose());
  }

  if (!ctx.tools) throw new Error('session-autonomy requires ctx.tools');
  const registration = ctx.tools.register(new ToolSessionPeers(deps), { primaryAgentOnly: true });
  ctx.onDispose(() => registration.dispose());

  // 工具层写过的路径记进 per-session 台账，`session_peers` 才能回答「谁改的」。
  const writeTracking = installSessionWriteTracking(deps);
  ctx.onDispose(() => writeTracking.dispose());

  if (!ctx.prompt) throw new Error('SessionAutonomyPlugin requires ctx.prompt');
  // 排在最末：内容随别的会话起落而变化，放在前缀里会连累前面稳定的段落一起失效。
  const concurrencyDisposable = ctx.prompt.section({
    id: 'concurrency',
    label: '并发会话',
    order: 1100,
    render: () => buildConcurrencyNotice(deps),
  });
  ctx.onDispose(() => concurrencyDisposable.dispose());
}

type ReadCloudPage = CloudSessionClient['list'];
const log = logger('session-autonomy');

export function createCloudPeerReader(readPage: ReadCloudPage): () => Promise<CloudPeerSession[]> {
  let inFlight: Promise<CloudPeerSession[]> | undefined;
  return () =>
    (inFlight ??= listCloudSessions(readPage).finally(() => {
      inFlight = undefined;
    }));
}

export function createCloudRunningReader(
  readRunning: () => Promise<{
    sessionIds: string[];
    sessions?: Array<{
      id?: string;
      title?: string | null;
      cwd?: string | null;
      updatedAt?: number;
      originMachineId?: string;
    }>;
  }>,
): () => Promise<CloudPeerSession[]> {
  let inFlight: Promise<CloudPeerSession[]> | undefined;
  return () =>
    (inFlight ??= readRunning()
      .then(({ sessionIds, sessions }) => {
        const projected = Array.isArray(sessions)
          ? sessions.flatMap((session) => {
              const sessionId = typeof session.id === 'string' ? session.id : '';
              if (!sessionId) return [];
              return [{
                sessionId,
                running: true,
                ...(typeof session.title === 'string' ? { title: session.title } : {}),
                ...(typeof session.cwd === 'string' ? { cwd: session.cwd } : {}),
                ...(typeof session.updatedAt === 'number' ? { updatedAt: session.updatedAt } : {}),
                ...(typeof session.originMachineId === 'string'
                  ? { originMachineId: session.originMachineId }
                  : {}),
              }];
            })
          : [];
        if (projected.length > 0) return projected;
        return sessionIds.map((sessionId) => ({ sessionId, running: true }));
      })
      .finally(() => {
        inFlight = undefined;
      }));
}

async function listCloudSessions(readPage: ReadCloudPage): Promise<CloudPeerSession[]> {
  const started = performance.now();
  const sessions: CloudPeerSession[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let slowestPageMs = 0;
  let complete = false;
  try {
    do {
      // session_peers only needs the light session projection. Use the same large
      // page size as the desktop index reader; 100 made a 2,500-session account
      // require 25 sequential HTTP requests before the tool could answer.
      pages += 1;
      const pageStarted = performance.now();
      const page = await readPage(5000, cursor).finally(() => {
        slowestPageMs = Math.max(slowestPageMs, performance.now() - pageStarted);
      });
      for (const row of page.sessions) {
        const value = row as Record<string, unknown>;
        if (typeof value.id !== 'string') continue;
        sessions.push({
          sessionId: value.id,
          title: typeof value.title === 'string' ? value.title : undefined,
          cwd: typeof value.cwd === 'string' ? value.cwd : undefined,
          updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : undefined,
          createdAt: typeof value.createdAt === 'number' ? value.createdAt : undefined,
          running: value.running === true,
          originMachineId: typeof value.originMachineId === 'string' ? value.originMachineId : undefined,
        });
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('云会话服务返回无效分页游标');
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    complete = true;
    return sessions;
  } finally {
    const durationMs = Math.round(performance.now() - started);
    const fields = { complete, durationMs, pages, rows: sessions.length, slowestPageMs: Math.round(slowestPageMs) };
    if (!complete || durationMs >= 300) log.warn('cloud-peers.list', fields);
    else log.debug('cloud-peers.list', fields);
  }
}
