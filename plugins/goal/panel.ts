import type {
  PluginPanelAction,
  PluginPanelHandler,
  PluginPanelTone,
  PluginPanelView,
} from '@packages/mica-plugin/index.js';
import { labels, live, MAX_OBJECTIVE, resumable, reviewStats, type Goal } from './state.js';

export function view(g?: Goal, key = ''): PluginPanelView {
  if (!g) return { title: 'Goal' };
  const running = live(g.phase);
  const ended = !resumable(g);
  const tone: PluginPanelTone = running ? 'accent' : g.phase === 'achieved' ? 'ok' : ended ? 'muted' : 'warn';
  const token = key || `${g.id}.${g.revision}`;
  if (ended) return { title: 'Goal', status: { label: labels[g.phase], tone } };
  const actions: PluginPanelAction[] = [
    running
      ? { id: `pause.${token}`, label: '暂停', icon: 'pause' }
      : { id: `resume.${token}`, label: '恢复', icon: 'play', tone: 'primary' },
    { id: `edit.${token}`, label: '修改目标', icon: 'edit', tone: 'ghost' },
    { id: `stop.${token}`, label: '停止', icon: 'stop', tone: 'danger' },
  ];
  const items = g.checks.length
    ? g.checks.map((c, index) => ({
        key: `${g.id}:${index}`,
        label: c.title,
        detail: c.evidence || c.method,
        status: c.status === 'verified' ? ('completed' as const) : c.status === 'failed' ? ('failed' as const) : ('pending' as const),
      }))
    : [
        {
          key: `${g.id}:planning`,
          label: running ? '正在制定验收条件…' : labels[g.phase],
          status: running ? ('in_progress' as const) : ('pending' as const),
        },
      ];
  return {
    title: 'Goal',
    subtitle: reviewStats(g),
    status: { label: labels[g.phase], tone },
    sections: [
      { title: '目标', text: g.objective },
      ...(g.reason ? [{ title: '当前进展', text: g.reason }] : []),
      ...(g.issues.length ? [{ title: '待处理', text: g.issues.join('\n') }] : []),
      ...(g.suggestions.length ? [{ title: '建议', text: g.suggestions.join('\n') }] : []),
    ],
    plan: {
      title: 'Goal',
      status: labels[g.phase],
      tone,
      items,
      actions,
    },
  };
}

export function panel(
  read: () => { goal?: Goal; key?: string },
  execute: (action: string, token: string) => Promise<string>,
): PluginPanelHandler {
  return {
    view() {
      const { goal, key } = read();
      return view(goal, key);
    },
    async action({ action, text }) {
      if (action === 'start') return { compose: '/goal', composePrefix: true };
      const { goal, key } = read();
      const token = key ?? `${goal?.id}.${goal?.revision}`;
      const op = action.split('.')[0];
      if (!goal || !resumable(goal) || action !== `${op}.${token}`)
        return { message: '目标状态已更新，请查看最新进度。' };
      if (op === 'edit') {
        if (!text?.trim()) return { compose: `/goal edit ${goal.objective}` };
        if (text.trim().length > MAX_OBJECTIVE) throw new Error(`目标应为 1 到 ${MAX_OBJECTIVE} 字。`);
        return { message: await execute(`edit ${text.trim()}`, token) };
      }
      if (!['pause', 'stop', 'resume'].includes(op)) throw new Error('未知目标操作');
      return { message: await execute(op, token) };
    },
  };
}
