import type { LocalSessionPresence } from '@packages/mica-session/index.js';

function formatElapsed(startedAt: string, now: number): string {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return '运行时间未知';
  const elapsed = Math.max(0, now - started);
  if (elapsed < 60_000) return '刚刚开始';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `已运行 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `已运行 ${hours} 小时 ${minutes % 60} 分`;
  return `已运行 ${Math.floor(hours / 24)} 天`;
}

/** `mica peers` 的文本输出；`--json` 直接打印记录数组。 */
export function formatLocalPeers(sessions: LocalSessionPresence[], now = Date.now()): string {
  if (sessions.length === 0) return '本机没有正在运行的 Mica 会话。';
  const lines = [`本机正在运行的 Mica 会话：${sessions.length} 个`];
  sessions.forEach((session, index) => {
    lines.push('', `${index + 1}. ${session.sessionId}`);
    if (session.title) lines.push(`   标题: ${session.title}`);
    lines.push(`   pid: ${session.pid} · cwd: ${session.cwd ?? '(未读到)'}`);
    const meta = [
      session.model ? `model ${session.model}` : '',
      session.role ? `role ${session.role}` : '',
      `本轮${formatElapsed(session.startedAt, now)}`,
    ].filter(Boolean);
    lines.push(`   ${meta.join(' · ')}`);
  });
  return lines.join('\n');
}
