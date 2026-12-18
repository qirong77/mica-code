import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  normalizePluginPanelView,
  normalizePluginPanelActionResult,
  type PluginContext,
} from '@packages/mica-plugin/index.js';
import { validatePluginStateValue } from '@packages/mica-plugin/PluginSessionState.js';
import {
  command,
  describe as describeGoal,
  limits,
  newGoal,
  progress,
  restore,
  transition,
  type Goal,
} from './state.js';
import { Evidence, evaluate, plan } from './evaluation.js';
import { GoalRun } from './GoalRun.js';
import { panel, view } from './panel.js';

const budget = limits({});
const criterion = { title: '读回文件', method: '读取路径并核对内容', kind: 'tool' };
const planned = JSON.stringify({ criteria: [criterion] });
const check = { id: 1, pass: true, refs: [1], evidence: '包含示例内容' };
const approved = { decision: 'pass', summary: '通过', issues: [], suggestions: [], checks: [check] };
const observation = { name: 'read_file', input: '{}', result: '示例内容', isError: false };
const goal = (): Goal => ({ ...newGoal('完成测试', budget), checks: plan(planned) });
const controller = () => new AbortController().signal;

afterEach(() => {
  vi.useRealTimers();
});

describe('Goal commands and state', () => {
  it('does not hijack ordinary questions or similar command names', () => {
    for (const s of ['talk about /goal', '/goals', '/goal-setting', 'goal', '/other'])
      expect(command(s)).toBeUndefined();
    expect(command('/goal 修复 A\n同时验证 B')).toEqual({ action: 'start', text: '修复 A\n同时验证 B' });
    expect(command('/goal resume 保留 B')).toEqual({ action: 'resume', text: '保留 B' });
    expect(command('/goal stop the animation')?.action).toBe('start');
  });
  it('never revives old execution handles, replaces active goals or promotes stale evidence on resume', () => {
    const g = goal();
    g.checks[0].status = 'verified';
    g.checks[0].evidence = '过期结果';
    const restored = restore(g)!;
    expect(restored.phase).toBe('paused');
    expect(transition(command('/goal another')!, restored, budget)).not.toHaveProperty('run');
    const result = transition(command('/goal resume')!, restored, budget);
    expect(result).toMatchObject({ run: { id: g.id, checks: [{ status: 'pending', evidence: '' }] } });
    expect(transition(command('/goal edit 新要求')!, restored, budget)).toMatchObject({
      run: { objective: '新要求', checks: [] },
    });
    expect(transition(command('/goal stop')!, restored, budget)).toMatchObject({ save: { phase: 'cancelled' } });
    expect(transition(command('/goal resume')!, { ...g, phase: 'cancelled' }, budget)).not.toHaveProperty('run');
    expect(transition(command('/goal edit stale')!, { ...g, phase: 'cancelled' }, budget)).not.toHaveProperty('run');
    expect(g.checks[0].status).toBe('verified');
  });
  it('rejects malformed persisted state and invalid configuration', () => {
    expect(() => restore({ version: 0 })).toThrow();
    expect(() => restore({ ...goal(), checks: [{}] })).toThrow();
    expect(limits({ minutes: '-1', rounds: '1.1', requests: 'Infinity', tokens: '12' })).toEqual(budget);
    expect(transition(command(`/goal ${'a'.repeat(4001)}`)!, undefined, budget)).not.toHaveProperty('run');
  });
  it('formats status text with clear line breaks and ignores the removed token budget', () => {
    const g = {
      ...goal(),
      reason: '已完成',
      checks: [{ ...goal().checks[0], status: 'verified' as const, evidence: '读到了示例' }],
    };
    const text = describeGoal(g);
    expect(text.split('\n')).toContain('验收条件');
    expect(text).toContain('- ✓ 读回文件：读到了示例');
    expect(text).not.toContain('tokens');
    expect(progress(g)).not.toContain('tokens');
    expect(limits({ tokens: '1000' })).toEqual(budget);
  });
  it('keeps long Chinese goals, conclusions and records within the session quota', () => {
    const g = goal();
    g.objective = '字'.repeat(4000);
    g.checks = Array.from({ length: 10 }, () => ({
      ...g.checks[0],
      title: '项'.repeat(160),
      method: '验'.repeat(160),
      evidence: '证'.repeat(220),
    }));
    g.log = Array(8).fill('记'.repeat(220));
    g.issues = Array(8).fill('问'.repeat(160));
    g.suggestions = Array(6).fill('议'.repeat(160));
    expect(validatePluginStateValue(g)).toBeNull();
  });
});

describe('independent evidence checks', () => {
  it.each([
    '{}',
    '{"criteria":[]}',
    JSON.stringify({ criteria: [criterion, criterion] }),
    '{"criteria":[{"title":"x"}]}',
  ])('rejects bad plans %s', (s) => {
    expect(() => plan(s)).toThrow();
  });
  it('rejects false approval without a relevant successful observation and after a subsequent write', () => {
    const proof = new Evidence();
    const approve = () => evaluate(JSON.stringify(approved), goal(), proof).passed;
    expect(approve()).toBe(false);
    proof.add(observation);
    expect(approve()).toBe(true);
    proof.add({ ...observation, name: 'apply_patch' });
    expect(approve()).toBe(false);
  });
  it.each([
    { name: 'todo_write' },
    { name: 'write_file' },
    { isError: true },
    { result: '' },
    { name: 'run_shell', result: 'exit_code: 1\nfailed' },
    { name: 'run_shell', result: 'exit_code: 0\nstdout_truncated: true' },
    { name: 'background_tasks', result: 'status: running' },
    { name: 'background_tasks', result: 'status: failed\nexit_code: 1' },
    { name: 'wait_for', result: 'status: timeout' },
    { name: 'browser_control', result: '{"ok":false}' },
  ])('rejects unusable observations %j', (update) => {
    const proof = new Evidence();
    proof.add({ ...observation, ...update });
    expect(evaluate(JSON.stringify(approved), goal(), proof).passed).toBe(false);
  });
  it('only accepts an image after a reviewer has supplied an observation for its actual id', () => {
    const evidence = new Evidence();
    evidence.add({
      ...observation,
      result: '',
      images: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }],
    });
    expect(evidence.fresh).toBe(false);
    evidence.reviewed('没有图片');
    expect(evidence.fresh).toBe(false);
    evidence.reviewed('IMAGE#1 真实页面显示了目标');
    expect(evidence.fresh).toBe(true);
    expect(JSON.stringify(evidence.samples)).not.toContain('aGVsbG8=');
  });
  it('requires exact coverage and rejects unknown receipts and conflicting findings', () => {
    const proof = new Evidence();
    proof.add(observation);
    const verdict = (changes: object) => evaluate(JSON.stringify({ ...approved, ...changes }), goal(), proof);
    expect(() => verdict({ checks: [] })).toThrow();
    expect(() => verdict({ checks: [{ ...check, id: 2 }] })).toThrow();
    expect(verdict({ checks: [{ ...check, refs: [999] }] }).passed).toBe(false);
    expect(verdict({ issues: ['还未验证'] }).passed).toBe(false);
    expect(verdict({ checks: [{ ...check, pass: false }] }).passed).toBe(false);
  });
  it('bounds and redacts samples and ignores elapsed time when detecting repeated work', () => {
    const proof = new Evidence();
    for (let i = 0; i < 30; i++)
      proof.add({ ...observation, result: `duration_ms: ${i}\nBearer private-value\n${'x'.repeat(4000)}` });
    expect(proof.samples).toHaveLength(18);
    expect(JSON.stringify(proof.samples)).not.toContain('private-value');
    expect(proof.distinct).toBe(1);
  });
});

function fixture(replies: string[] = [], settings: Record<string, string> = {}) {
  const owner = {};
  const save = vi.fn();
  const stop = vi.fn();
  const request = vi.fn(async () => ({ text: replies.shift() || 'invalid' }));
  const audit = vi.fn(async () => ({ status: 'completed', output: '检查完成' }));
  const notice = vi.fn();
  const queue: { source: string; queueMode: string }[] = [];
  const ctx = {
    session: { describe: () => ({ id: 'one' }), messages: () => [] },
    sessionState: { set: save },
    health: { clear: vi.fn(), report: vi.fn() },
    runtime: { queue: { list: () => queue } },
    llm: { request },
    subagents: { run: audit },
    ui: { notice },
  } as unknown as PluginContext;
  const g = newGoal('完成指定任务', limits(settings));
  const run = new GoalRun(ctx, owner, g, vi.fn());
  run.attach(stop);
  return { run, g, stop, owner, save, request, audit, queue, notice };
}

describe('bounded execution', () => {
  it('returns empty or truncated drafts for correction without asking a model to approve them', async () => {
    const { run, request, g, notice } = fixture([planned], { rounds: '2' });
    await run.prepare(controller());
    expect(await run.review('partial', controller(), true)).toEqual({ action: 'continue' });
    expect(g.phase).toBe('repairing');
    expect(await run.review('', controller())).toMatchObject({ action: 'replace', reply: '' });
    expect(g.phase).toBe('paused');
    expect(notice).toHaveBeenCalledWith(
      expect.stringContaining('验收次数上限'),
      expect.objectContaining({ variant: 'compact', command: '/goal', status: 'warning' }),
    );
    expect(request).toHaveBeenCalledOnce();
  });
  it('persists a plan, handles a failed review, then accepts real evidence', async () => {
    const { run, g, audit, owner, save } = fixture([
      planned,
      JSON.stringify(approved),
      JSON.stringify({ ...approved, checks: [{ ...check, refs: [2] }] }),
    ]);
    const signal = controller();
    expect(await run.prepare(signal)).toEqual({ checkpoint: true });
    expect(await run.prepare(signal)).toHaveProperty('instruction');
    expect(await run.review('完成', signal)).toEqual({ action: 'continue' });
    expect(g.phase).toBe('repairing');
    expect(audit).not.toHaveBeenCalled();
    run.tools([{ ...observation, name: 'write_file' }, observation]);
    expect(await run.review('已核对', signal)).toEqual({ action: 'accept' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ caller: { owner }, contextMode: 'none', signal }));
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'achieved', rounds: 2 }), owner);
    run.close();
  });
  it('does not approve malformed results or retry indefinitely', async () => {
    const { run, request, g, notice } = fixture();
    expect(await run.prepare(controller())).toEqual({ reply: '' });
    expect(g.phase).toBe('paused');
    expect(notice).toHaveBeenCalledWith(
      expect.stringContaining('规划或验收请求失败'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('asks for a human when genuinely blocked, without claiming success', async () => {
    const { run, g, notice } = fixture([
      planned,
      JSON.stringify({
        ...approved,
        decision: 'blocked',
        summary: '需要授权',
        checks: [{ ...check, pass: false, refs: [] }],
      }),
    ]);
    await run.prepare(controller());
    expect(await run.review('待授权', controller())).toMatchObject({
      action: 'replace',
      reply: '',
    });
    expect(g.phase).toBe('blocked');
    expect(notice).toHaveBeenCalledWith(
      expect.stringContaining('需要授权'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
  });
  it('handles steering at review boundaries, invalidates old criteria and replans', async () => {
    const { run, g, queue, request } = fixture([planned, planned]);
    await run.prepare(controller());
    queue.push({ source: 'ui', queueMode: 'after_iteration' });
    expect(await run.review('old', controller())).toEqual({ action: 'continue' });
    expect(request).toHaveBeenCalledTimes(1);
    run.tools([observation]);
    run.steer('/goal edit new objective');
    expect(g.objective).toBe('new objective');
    expect(g.checks).toHaveLength(0);
    await run.prepare(controller());
    expect(request).toHaveBeenCalledTimes(2);
    request.mockResolvedValueOnce({ text: JSON.stringify(approved) });
    expect(await run.review('old evidence', controller())).toEqual({ action: 'continue' });
    run.close();
  });
  it('pauses after an unchanged tool loop or two stagnant reviews', async () => {
    const a = fixture([planned]);
    await a.run.prepare(controller());
    for (let i = 0; i < 5; i++) a.run.tools([observation]);
    expect(await a.run.prepare(controller())).toEqual({ reply: '' });
    expect(a.notice).toHaveBeenCalledWith(
      expect.stringContaining('连续四批工具调用'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
    const b = fixture([planned, JSON.stringify(approved), JSON.stringify(approved)]);
    await b.run.prepare(controller());
    await b.run.review('未验证', controller());
    expect(await b.run.review('未验证', controller())).toMatchObject({ action: 'replace', reply: '' });
    expect(b.g.reason).toContain('没有新进展');
    expect(b.notice).toHaveBeenCalledWith(
      expect.stringContaining('没有新进展'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
  });
  it('enforces request, time and round limits separately', async () => {
    vi.useFakeTimers();
    const b = fixture([planned], { requests: '1' });
    await b.run.prepare(controller());
    await b.run.prepare(controller());
    expect(await b.run.prepare(controller())).toEqual({ reply: '' });
    expect(b.notice).toHaveBeenCalledWith(
      expect.stringContaining('主请求次数上限'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
    const c = fixture([planned, JSON.stringify(approved)], { rounds: '1' });
    await c.run.prepare(controller());
    expect(await c.run.review('不足', controller())).toMatchObject({ action: 'replace', reply: '' });
    expect(c.notice).toHaveBeenCalledWith(
      expect.stringContaining('验收次数上限'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
    const d = fixture([], { minutes: '1' });
    vi.advanceTimersByTime(60000);
    expect(d.stop).toHaveBeenCalledOnce();
    expect(d.g.phase).toBe('paused');
    expect(d.notice).toHaveBeenCalledWith(
      expect.stringContaining('时间预算'),
      expect.objectContaining({ command: '/goal', status: 'warning' }),
    );
  });
  it('never allows a late model reply or timeout to reactivate a stopped run', async () => {
    vi.useFakeTimers();
    const { run, g, stop } = fixture([planned]);
    const pending = run.prepare(controller());
    run.stop('cancelled', '用户停止');
    run.steer('/goal edit 消息晚到');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    vi.runAllTimers();
    expect(stop).toHaveBeenCalledOnce();
    expect(g.phase).toBe('cancelled');
  });
});

describe('Goal desktop controls', () => {
  it('normalizes the plan dock and rejects stale actions across runs', async () => {
    const execute = vi.fn(async () => 'ok');
    const g = {
      ...goal(),
      checks: [{ ...goal().checks[0], status: 'failed' as const, evidence: '读到了示例' }],
    };
    const handler = panel(() => ({ goal: g, key: 'run1' }), execute);
    const normalized = normalizePluginPanelView(view(g, 'run1'));
    expect(normalized.cards).toBeUndefined();
    expect(normalized.plan).toMatchObject({
      title: 'Goal',
      status: '制定验收标准',
      items: [{ label: '读回文件', detail: '读到了示例', status: 'failed' }],
    });
    expect(normalized.plan?.actions?.map((action) => action.id)).toEqual([
      'pause.run1',
      'edit.run1',
      'stop.run1',
    ]);
    expect(normalized.plan?.actions?.map((action) => action.icon)).toEqual(['pause', 'edit', 'stop']);
    const paused = normalizePluginPanelView(view({ ...g, phase: 'paused' }, 'run1'));
    expect(paused.plan?.actions?.[0]).toMatchObject({ icon: 'play', tone: 'primary', label: '恢复' });
    await handler.action({ action: 'stop.run0' });
    expect(execute).not.toHaveBeenCalled();
    await handler.action({ action: 'pause.run1' });
    expect(execute).toHaveBeenCalledWith('pause', 'run1');
    expect(await handler.action({ action: 'edit.run1' })).toMatchObject({
      compose: `/goal edit ${g.objective}`,
    });
    await handler.action({ action: 'edit.run1', text: '新目标' });
    expect(execute).toHaveBeenCalledWith('edit 新目标', 'run1');
    expect(normalizePluginPanelActionResult(await handler.action({ action: 'start' }))).toMatchObject({
      compose: '/goal',
      composePrefix: true,
    });
    expect(view({ ...g, phase: 'achieved' }).plan).toBeUndefined();
  });
});
