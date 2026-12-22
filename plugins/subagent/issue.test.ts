import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { buildSubagentIssuePrompt } from './issue.js';
import { SubagentRegistry } from './registry.js';
import { SubagentProcess } from './subagentProcess.js';

afterEach(() => vi.restoreAllMocks());

function processFor(id: string) {
  return {
    sessionId: id,
    cwd: '/tmp',
    closed: false,
    transcript: { finishedTurnCount: 0 },
    send: vi.fn(async () => ({ queued: false })),
    close: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
  } as unknown as SubagentProcess;
}

describe('subagent issue prompt', () => {
  it('tags the whole envelope and ends with the receipt tags', () => {
    expect(
      buildSubagentIssuePrompt({ parentId: 'parent-a', parentTitle: '需求开发', task: '  做 X  ' }),
    ).toBe([
      '<task>',
      '做 X',
      '</task>',
      '',
      '<context>',
      '<parent-title>需求开发</parent-title>',
      '<parent-id>parent-a</parent-id>',
      '</context>',
      '',
      '<instructions>',
      '这是父会话派发给你的一个 issue。请围绕 <task> 执行；信息不足或被阻塞时不要猜，把缺什么写进 <remaining>。',
      '完成后最后一条消息用下面四个标签收尾（父会话按它们取回执）：',
      '<conclusion>…</conclusion>',
      '<changes>…</changes>',
      '<verification>…</verification>',
      '<remaining>…（没有就写「无」）</remaining>',
      '</instructions>',
    ].join('\n'));
  });

  it('drops the parent id line when the parent session is not persisted', () => {
    const prompt = buildSubagentIssuePrompt({ parentId: null, parentTitle: '临时会话', task: '做 Y' });
    expect(prompt.startsWith('<task>\n做 Y\n</task>\n')).toBe(true);
    expect(prompt).not.toContain('未落盘');
    expect(prompt).not.toContain('<parent-id>');
    expect(prompt).toContain('<parent-title>临时会话</parent-title>');
    // 回执模板是四个标签：`renderCollect` 按这些标签取字段。
    expect(prompt).toContain([
      '<conclusion>…</conclusion>',
      '<changes>…</changes>',
      '<verification>…</verification>',
      '<remaining>…（没有就写「无」）</remaining>',
    ].join('\n'));
  });

  it('keeps a nested A to B to C parent chain', async () => {
    let current = { id: 'session-a', cwd: '/tmp', title: 'A', role: 'default' };
    const parent = new SubagentRegistry(
      { session: { describe: () => current }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext,
      current.id,
      current.cwd,
      () => current.role,
    );
    const child = processFor('session-b');
    const grandchild = processFor('session-c');
    const start = vi.spyOn(SubagentProcess, 'start')
      .mockResolvedValueOnce(child)
      .mockResolvedValueOnce(grandchild);

    const b = await parent.spawn({ prompt: '任务 X', title: 'B' });
    expect(b.ok).toBe(true);
    expect(start.mock.calls[0]?.[0]).toMatchObject({ parentSessionId: 'session-a' });
    expect(child.send).toHaveBeenCalledWith(expect.stringContaining('<parent-id>session-a</parent-id>'));
    // 侧栏读的是子会话自己的落盘标题：派活时给的名字要写进它，而不是留给
    // `derive` 按第一条消息整段截出来的标题。
    expect(child.rename).toHaveBeenCalledWith('B');

    current = { id: 'session-b', cwd: '/tmp', title: 'B', role: 'default' };
    const childRegistry = new SubagentRegistry(
      { session: { describe: () => current }, logger: { info() {}, warn() {}, error() {} } } as unknown as PluginContext,
      current.id,
      current.cwd,
      () => current.role,
    );
    const c = await childRegistry.spawn({ prompt: '任务 Y', title: 'C' });
    expect(c.ok).toBe(true);
    expect(start.mock.calls[1]?.[0]).toMatchObject({ parentSessionId: 'session-b' });
    expect(grandchild.send).toHaveBeenCalledWith(expect.stringContaining('<parent-id>session-b</parent-id>'));
    await parent.closeAll();
    await childRegistry.closeAll();
  });

  it('spawns anyway when the child refuses to be renamed', async () => {
    const current = { id: 'session-a', cwd: '/tmp', title: 'A', role: 'default' };
    const warnings: unknown[] = [];
    const parent = new SubagentRegistry(
      {
        session: { describe: () => current },
        logger: { info() {}, warn: (...args: unknown[]) => warnings.push(args), error() {} },
      } as unknown as PluginContext,
      current.id,
      current.cwd,
      () => current.role,
    );
    const child = processFor('session-b');
    (child.rename as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('unsupported'));
    vi.spyOn(SubagentProcess, 'start').mockResolvedValueOnce(child);

    const b = await parent.spawn({ prompt: '任务 X' });
    expect(b.ok).toBe(true);
    expect(child.send).toHaveBeenCalled();
    expect(warnings.length).toBe(1);
    await parent.closeAll();
  });
});
