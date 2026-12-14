import type { PluginContext } from '@packages/mica-plugin/index.js';
import { commandHostToken } from '@packages/mica-builtin-commands/commandHost.js';
import type { CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import { ToolSessionPeers } from './SessionAutonomyTools.js';
import { formatSameCwdPeer, readPeerSnapshot, type SessionPeerDeps } from './sessionPeers.js';
import { installSessionWriteTracking } from './sessionWriteTracking.js';

/**
 * 同一个工作目录上还有别的本机会话在跑时的提醒。
 *
 * 这一段是**宿主主动**给的，不靠模型「怀疑了才去查」：真实事故里模型非常确信那些改动
 * 是自己的子代理写的，从头到尾没查过一次 `session_peers`。只写判断依据，不写教条。
 *
 * 只看本机事实（本机在场记录，见 `mica-session/localPresence.ts`），不查询云端：别的机器上的会话不会改本机文件。
 */
export function buildConcurrencyNotice(deps: SessionPeerDeps): string {
  const snapshot = readPeerSnapshot(deps);
  if (snapshot.sameCwd.length === 0) return '';
  const peers = snapshot.sameCwd.map((peer) => formatSameCwdPeer(peer)).join('\n');
  return `# 并发会话

本机还有 ${snapshot.sameCwd.length} 个 Mica 会话在同一个工作目录上：
${peers}

本机同目录会话会直接改同一批文件。\`git status\` / \`git diff\` 不记录作者，所以：
- 「本轮开始时 \`git status\` 是干净的」推不出「现在的改动都是我的或我子代理的」；
- 不确定归属就调 \`session_peers\`，它会列出每个并发会话本轮写过的文件；
- 不属于本次任务的改动只能报告（说清哪几处、疑似来自哪条会话），不能回滚、还原、重排或格式化整份文件。`;
}

export default function setupSessionAutonomy(ctx: PluginContext): void {
  const host = ctx.services.get(commandHostToken);
  if (!host) throw new Error('session-autonomy requires the builtin command host');
  const services: CommandRuntimeServices = host.services;
  const deps: SessionPeerDeps = { services };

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
