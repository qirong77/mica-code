import type {
  PluginPanelAction,
  PluginPanelHandler,
  PluginPanelTone,
  PluginPanelView,
} from '@packages/mica-plugin/index.js';
import { clip, labels, live, MAX_OBJECTIVE, progress, resumable, type Goal } from './state.js';

export function view(g?: Goal, key = ''): PluginPanelView {
  const start: PluginPanelAction = { id: 'start', label: '在输入框设置目标', tone: 'primary' };
  if (!g)
    return {
      title: 'Goal',
      subtitle: '自主执行和验收',
      sections: [
        {
          title: '目标',
          text: '写下你希望得到的结果。Mica 会列出验收条件，检查实际产物，发现遗漏后继续修复。你可以随时补充要求或暂停。',
          actions: [start],
        },
      ],
    };
  const running = live(g.phase);
  const ended = !resumable(g);
  const tone: PluginPanelTone = running ? 'accent' : g.phase === 'achieved' ? 'ok' : ended ? 'muted' : 'warn';
  const token = key || `${g.id}.${g.revision}`;
  const actions: PluginPanelAction[] = ended
    ? [start]
    : [
        running ? { id: `pause.${token}`, label: '暂停' } : { id: `resume.${token}`, label: '恢复', tone: 'primary' },
        { id: `stop.${token}`, label: '停止', tone: 'danger' },
      ];
  const passed = g.checks.filter((c) => c.status === 'verified').length;
  return {
    title: 'Goal',
    status: { label: labels[g.phase], tone },
    shortcutStates: {
      goal: {
        badge: ended ? (g.phase === 'achieved' ? '✓' : '') : g.checks.length ? `${passed}/${g.checks.length}` : '…',
      },
    },
    cards: ended
      ? []
      : [
          {
            id: 'progress',
            revision: `${token}.${g.revision}`,
            title: `${labels[g.phase]}　${clip(g.objective, 52)}`,
            tone,
            summary: progress(g),
            detail: g.issues[0] || g.reason || g.checks.find((c) => c.status !== 'verified')?.title,
            actions,
          },
        ],
    sections: [
      {
        title: '目标',
        ...(ended
          ? { text: g.objective }
          : {
              editor: {
                value: g.objective,
                action: `edit.${token}`,
                editLabel: '修改目标',
                saveLabel: running ? '更新并继续' : '更新并恢复',
              },
            }),
        rows: [
          { label: '累计', value: progress(g), wrap: true },
          {
            label: '本次上限',
            value: `${g.limits.minutes} 分钟 · ${g.limits.rounds} 次验收 · ${g.limits.requests} 次主请求 · ${g.limits.tokens.toLocaleString('en-US')} tokens`,
            wrap: true,
          },
          ...(g.reason ? [{ label: '结论', value: g.reason, wrap: true, tone }] : []),
        ],
        actions,
      },
      ...(g.checks.length
        ? [
            {
              title: '验收记录',
              subtitle: `${passed} / ${g.checks.length}`,
              rows: g.checks.map((c) => ({
                label: c.status === 'verified' ? '通过' : c.status === 'failed' ? '待修复' : '待验证',
                value: `${c.title}\n${c.method}${c.evidence ? `\n${c.evidence}` : ''}`,
                wrap: true,
                tone: (c.status === 'verified' ? 'ok' : c.status === 'failed' ? 'warn' : 'muted') as PluginPanelTone,
              })),
            },
          ]
        : []),
      ...(g.issues.length ? [{ title: '待处理', text: g.issues.join('\n') }] : []),
      ...(g.suggestions.length ? [{ title: '可选改进', text: g.suggestions.join('\n') }] : []),
      ...(g.log.length ? [{ title: '最近进展', text: g.log.slice().reverse().join('\n'), collapsed: true }] : []),
    ],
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
        if (!text?.trim() || text.trim().length > MAX_OBJECTIVE) throw new Error(`目标应为 1 到 ${MAX_OBJECTIVE} 字。`);
        return { message: await execute(`edit ${text.trim()}`, token) };
      }
      if (!['pause', 'stop', 'resume'].includes(op)) throw new Error('未知目标操作');
      return { message: await execute(op, token) };
    },
  };
}
