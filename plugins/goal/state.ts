import { randomUUID } from 'node:crypto';

export const labels = {
  planning: '制定验收标准',
  running: '执行中',
  reviewing: '独立审查',
  verifying: '验收中',
  repairing: '修复中',
  paused: '已暂停',
  blocked: '需要你处理',
  achieved: '已通过验收',
  cancelled: '已停止',
} as const;
export type Phase = keyof typeof labels;
export type Criterion = {
  title: string;
  method: string;
  kind: 'tool' | 'answer';
  status: 'pending' | 'failed' | 'verified';
  evidence: string;
};
export type Limits = { minutes: number; rounds: number; tokens: number; requests: number };
export type Goal = {
  version: 1;
  id: string;
  revision: number;
  objective: string;
  phase: Phase;
  checks: Criterion[];
  reason: string;
  issues: string[];
  suggestions: string[];
  log: string[];
  elapsed: number;
  tokens: number;
  requests: number;
  rounds: number;
  limits: Limits;
};
export const HELP =
  '用 /goal <目标> 开始，或用 /goal status 查看进度。支持 pause、resume [补充要求]、edit <新目标> 和 stop。';
export const MAX_OBJECTIVE = 4000;
export function limits(settings: Record<string, string | undefined>): Limits {
  const number = (key: string, fallback: number, min: number, max: number) => {
    const value = Number(settings[key]);
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
  };
  return {
    minutes: number('minutes', 90, 1, 1440),
    rounds: number('rounds', 6, 1, 30),
    tokens: number('tokens', 2_000_000, 1000, 100_000_000),
    requests: number('requests', 100, 1, 1000),
  };
}
export function live(phase: Phase): boolean {
  return ['planning', 'running', 'reviewing', 'verifying', 'repairing'].includes(phase);
}
export function resumable(goal: Goal): boolean {
  return goal.phase !== 'achieved' && goal.phase !== 'cancelled';
}
export function clip(value: string, length: number): string {
  return value.length <= length ? value : value.slice(0, length - 1) + '…';
}
export function record(goal: Goal, text: string) {
  goal.log = [...goal.log, clip(text, 220)].slice(-8);
}
export function newGoal(objective: string, budget: Limits): Goal {
  return {
    version: 1,
    id: randomUUID(),
    revision: 0,
    objective,
    phase: 'planning',
    checks: [],
    reason: '',
    issues: [],
    suggestions: [],
    log: [],
    elapsed: 0,
    tokens: 0,
    requests: 0,
    rounds: 0,
    limits: budget,
  };
}
export function restore(raw: unknown): Goal | undefined {
  if (raw == null) return;
  const g = raw as Goal;
  if (
    g.version !== 1 ||
    typeof g.id !== 'string' ||
    typeof g.objective !== 'string' ||
    !g.objective.trim() ||
    !Object.hasOwn(labels, g.phase) ||
    typeof g.reason !== 'string' ||
    !g.limits ||
    ![
      g.revision,
      g.elapsed,
      g.tokens,
      g.requests,
      g.rounds,
      g.limits.minutes,
      g.limits.rounds,
      g.limits.tokens,
      g.limits.requests,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    ![g.issues, g.suggestions, g.log].every((a) => Array.isArray(a) && a.every((item) => typeof item === 'string')) ||
    !Array.isArray(g.checks) ||
    !g.checks.every(
      (c) =>
        c &&
        typeof c.title === 'string' &&
        typeof c.method === 'string' &&
        typeof c.evidence === 'string' &&
        ['tool', 'answer'].includes(c.kind) &&
        ['pending', 'verified', 'failed'].includes(c.status),
    )
  ) {
    throw new Error('这份 Goal 记录损坏或格式不再支持，请用 /goal <目标> 重新开始。');
  }
  // A disk snapshot alone never authorizes an automatic restart.
  const goal = structuredClone(g);
  if (live(goal.phase)) {
    goal.phase = 'paused';
    goal.reason = '上次运行中断，恢复后将重新核对当前产物。';
  }
  return goal;
}
export function progress(g: Goal) {
  const passed = g.checks.filter((c) => c.status === 'verified').length;
  return `${g.checks.length ? `通过 ${passed}/${g.checks.length} 项` : labels[g.phase]} · 验收 ${g.rounds} 次 · ${g.requests} 次主请求 · ${g.tokens.toLocaleString('en-US')} tokens · ${Math.floor(g.elapsed / 60000)}分${Math.floor(g.elapsed / 1000) % 60}秒`;
}
export function describe(g: Goal) {
  return [
    `Goal · ${labels[g.phase]}　${g.objective}`,
    progress(g),
    g.reason,
    ...g.checks.map(
      (c) =>
        `${c.status === 'verified' ? '✓' : c.status === 'failed' ? '✗' : '○'} ${c.title}　${c.evidence || c.method}`,
    ),
    ...g.issues.map((issue) => `待处理 · ${issue}`),
    ...g.suggestions.map((idea) => `建议 · ${idea}`),
    ...(resumable(g) && !live(g.phase) ? ['用 /goal resume [补充要求] 继续，或 /goal stop 结束目标。'] : []),
  ]
    .filter(Boolean)
    .join('\n');
}
export type Command = { action: 'start' | 'edit' | 'resume' | 'status' | 'pause' | 'stop' | 'help'; text: string };
export function command(input: string): Command | undefined {
  const match = /^\/goal(?:\s+([\s\S]*))?$/i.exec(input.trim());
  if (!match) return;
  const args = match[1]?.trim() ?? '';
  if (!args) return { action: 'status', text: '' };
  const sub = /^(status|pause|stop|resume|edit|help|start)(?:\s+([\s\S]*))?$/i.exec(args);
  if (!sub) return { action: 'start', text: args };
  const action = sub[1].toLowerCase() as Command['action'];
  if (sub[2] && !['edit', 'resume', 'start'].includes(action)) return { action: 'start', text: args };
  return { action, text: sub[2]?.trim() ?? '' };
}

export function transition(
  cmd: Command,
  current: Goal | undefined,
  budget: Limits,
): { reply: string; save?: Goal } | { run: Goal } {
  const { action, text } = cmd;
  if (action === 'help') return { reply: HELP };
  if (action === 'status') return { reply: current ? describe(current) : HELP };
  if (action !== 'start' && !current) return { reply: `还没有目标。${HELP}` };
  if (action === 'pause') return { reply: current ? describe(current) : HELP };
  if (action === 'stop' && current) {
    if (!resumable(current)) return { reply: describe(current) };
    const save: Goal = { ...current, phase: 'cancelled', reason: '用户已停止目标。', revision: current.revision + 1 };
    return { reply: describe(save), save };
  }
  if (current && resumable(current) && action === 'start')
    return { reply: `已有未结束的目标。用 /goal edit 修改，或用 /goal stop 结束后再创建。\n${describe(current)}` };
  if ((action === 'resume' || action === 'edit') && current && !resumable(current))
    return { reply: '目标已经结束。请用 /goal <目标> 开始新任务。' };
  const objective = action === 'resume' && current ? [current.objective, text].filter(Boolean).join('\n') : text;
  if (!objective) return { reply: HELP };
  if (objective.length > MAX_OBJECTIVE) return { reply: `目标超过 ${MAX_OBJECTIVE} 字，请精简，原目标未改变。` };
  if (!current || action === 'start') return { run: newGoal(objective, budget) };
  const changed = current.objective !== objective || action === 'edit';
  const g: Goal = {
    ...current,
    objective,
    limits: budget,
    reason: '',
    phase: changed || !current.checks.length ? 'planning' : 'running',
    checks: changed ? [] : current.checks.map((c) => ({ ...c, status: 'pending', evidence: '' })),
    issues: changed ? [] : current.issues,
    suggestions: changed ? [] : current.suggestions,
  };
  record(g, changed ? '用户更新了目标，重新规划并验收' : '从检查点恢复，先核对现状，再继续未完成的工作');
  return { run: g };
}
