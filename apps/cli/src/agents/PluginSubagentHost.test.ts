import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentMaxTurnsError } from '@packages/mica-agent/index.js';
import type { Skill } from '@packages/mica-skills/index.js';
import type { PluginSubagentApi, PluginSubagentType } from '@packages/mica-plugin/index.js';
import type { AgentRuntime } from '../agent/AgentRuntime.js';
import { createPluginSubagentHost } from './PluginSubagentHost.js';
import { SubagentTaskManager, type SubagentTaskManagerOptions } from './SubagentTaskManager.js';

type QueryOptions = {
  signal?: AbortSignal;
  maxTurns?: number;
  onIterationComplete?: () => void;
};

type QueryImpl = (prompt: string, options?: QueryOptions) => Promise<string>;

type PendingQuery = {
  query: QueryImpl;
  prompts: string[];
  /** Settle the oldest query that has not been settled yet. */
  settle(result: string): void;
  fail(error: unknown): void;
};

/**
 * A subagent query that stays pending until the test settles it, and rejects on
 * abort so the host's kill path always reaches its `finally`.
 */
function createPendingQuery(): PendingQuery {
  const prompts: string[] = [];
  const open = new Map<number, { resolve: (value: string) => void; reject: (error: unknown) => void }>();
  let nextId = 0;

  const query: QueryImpl = (prompt, options = {}) => {
    prompts.push(prompt);
    const id = nextId++;
    return new Promise<string>((resolve, reject) => {
      open.set(id, { resolve, reject });
      if (!options.signal) return;
      const onAbort = () => {
        open.delete(id);
        reject(new Error('aborted'));
      };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const takeOldest = () => {
    const oldest = [...open.entries()].at(0);
    if (!oldest) throw new Error('the subagent query has not started yet');
    open.delete(oldest[0]);
    return oldest[1];
  };

  return {
    query,
    prompts,
    settle: (result) => takeOldest().resolve(result),
    fail: (error) => takeOldest().reject(error),
  };
}

function exploreType(overrides: Partial<PluginSubagentType> = {}): PluginSubagentType {
  return {
    name: 'Explore',
    description: 'Read-only investigation',
    systemPrompt: 'Explore the codebase and report findings.',
    ...overrides,
  };
}

function createRuntimeStub(options: {
  query?: QueryImpl;
  messages?: unknown[];
  taskOwnerId?: string;
  provider?: { id: string; protocol: string };
  /** 会话可见的 skills（已应用默认注入开关）：子代理的系统提示词要用同一份。 */
  skills?: Skill[];
} = {}) {
  const query = options.query ?? (async () => 'subagent output');
  const usageHistory: unknown[] = [];
  const recordSubagentUsage = vi.fn();
  const createSubAgent = vi.fn((_options: unknown) => ({ query, usageHistory }));
  const runtime = {
    taskOwnerId: options.taskOwnerId ?? 'agent-runtime-under-test',
    createSubAgent,
    // Mirrors AgentRuntime.createClientOptions: undefined overrides are dropped, not spread in.
    createClientOptions: (overrides: Record<string, unknown> = {}) => {
      const merged: Record<string, unknown> = {
        provider: { id: 'test-provider', protocol: 'chat', ...options.provider, supportsEffort: true, contextWindowSize: 200_000 },
        model: 'test-model',
        effort: 'medium',
      };
      for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) merged[key] = value;
      }
      return merged;
    },
    recordSubagentUsage,
    getSnapshot: () => ({ messages: options.messages ?? [] }),
    availableSkills: () => options.skills ?? [],
  };
  return { runtime: runtime as unknown as AgentRuntime, createSubAgent, recordSubagentUsage };
}

function fakePath(...segments: string[]): string {
  return join(tmpdir(), 'mica-plugin-subagent-host', ...segments);
}

const taskManagers: SubagentTaskManager[] = [];
const temporaryHomes: Array<{ path: string; previous: string | undefined }> = [];

function createHarness(stubOptions: Parameters<typeof createRuntimeStub>[0] = {}, managerOptions: SubagentTaskManagerOptions = {}) {
  const taskManager = new SubagentTaskManager(managerOptions);
  taskManagers.push(taskManager);
  const stub = createRuntimeStub(stubOptions);
  const host = createPluginSubagentHost({ defaultAgent: stub.runtime, taskManager });
  const api: PluginSubagentApi = host.forPlugin('test-plugin');
  return {
    api,
    host,
    taskManager,
    runtime: stub.runtime,
    createSubAgent: stub.createSubAgent,
    recordSubagentUsage: stub.recordSubagentUsage,
  };
}

async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

afterEach(async () => {
  while (taskManagers.length > 0) await taskManagers.pop()?.stop();
  while (temporaryHomes.length > 0) {
    const home = temporaryHomes.pop()!;
    if (home.previous === undefined) delete process.env.MICA_HOME;
    else process.env.MICA_HOME = home.previous;
    rmSync(home.path, { recursive: true, force: true });
  }
});

describe('PluginSubagentHost type registry', () => {
  it('registers types per plugin, rejects duplicates, and disposes one at a time', () => {
    const harness = createHarness();
    const disposeExplore = harness.api.registerType(exploreType());
    harness.api.registerType(exploreType({ name: 'Implementer' }));

    expect(harness.api.listTypes().map((type) => type.name)).toEqual(['Explore', 'Implementer']);
    expect(() => harness.api.registerType(exploreType())).toThrow(/already registered/);
    // Names are matched case-insensitively, so " explore " is the same type.
    expect(() => harness.api.registerType(exploreType({ name: ' explore ' }))).toThrow(/already registered/);
    expect(harness.api.listTypes()).toHaveLength(2);

    disposeExplore.dispose();

    expect(harness.api.listTypes().map((type) => type.name)).toEqual(['Implementer']);
  });

  it('keeps one plugin blind to another plugin types', () => {
    const harness = createHarness();
    harness.api.registerType(exploreType());

    const other = harness.host.forPlugin('other-plugin');

    expect(other.listTypes()).toEqual([]);
    expect(other.getType('Explore')).toBeNull();
    expect(harness.api.listTypes()).toHaveLength(1);
  });

  it('resolves type names ignoring case and surrounding whitespace', () => {
    const harness = createHarness();
    harness.api.registerType(exploreType());

    expect(harness.api.getType(' explore ')?.name).toBe('Explore');
    expect(harness.api.getType('EXPLORE')?.name).toBe('Explore');
    expect(harness.api.getType('nope')).toBeNull();

    const resolved = harness.api.getType('Explore');
    resolved!.description = 'mutated by the caller';
    expect(harness.api.getType('Explore')?.description).toBe('Read-only investigation');
  });
});

describe('PluginSubagentHost run', () => {
  it('classifies maintenance before publishing the first task update and still records usage', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType({ activity: 'maintenance' }));
    const seen: string[] = [];
    const subscription = harness.taskManager.subscribe((task) => {
      seen.push(task.activity ?? 'delegation');
    });
    const request = harness.api.run({ description: 'maintain state', prompt: 'update internal notes' });
    await flushAsyncWork();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((value) => value === 'maintenance')).toBe(true);
    pending.settle('done');
    const result = await request;
    expect(result.status).toBe('completed');
    expect(harness.recordSubagentUsage).toHaveBeenCalledTimes(1);
    expect(harness.taskManager.get(result.taskId, harness.runtime)).toMatchObject({ activity: 'maintenance' });
    subscription();
  });

  it('interrupts a foreground reviewer at its token limit and never stores images in the task prompt', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({query:pending.query});
    harness.api.registerType(exploreType());
    const running = harness.api.run({description:'verify', prompt:'inspect', maxTokens:100,
      images:[{type:'image',source:{type:'base64',media_type:'image/png',data:'cGl4ZWxz'}}]});
    await flushAsyncWork();
    expect(JSON.stringify(pending.prompts)).toContain('cGl4ZWxz');
    expect(JSON.stringify(harness.api.tasks.list())).not.toContain('cGl4ZWxz');
    const child = harness.createSubAgent.mock.results[0].value as {onUsage: (usage: {totalTokens:number}) => void};
    child.onUsage({totalTokens:100});
    expect((await running).status).toBe('killed');
    expect(harness.recordSubagentUsage).toHaveBeenCalledOnce();
  });

  it('runs a subagent and records its usage once', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({
      query: pending.query,
      messages: [{ role: 'user', content: 'earlier question about the router' }],
    });
    harness.api.registerType(exploreType());

    const running = harness.api.run({ type: 'Explore', description: 'look around', prompt: 'inspect the repo' });
    await flushAsyncWork();

    expect(harness.createSubAgent).toHaveBeenCalledTimes(1);
    expect(pending.prompts).toHaveLength(1);
    expect(pending.prompts[0]).toContain('inspect the repo');
    // Default context mode (brief) prepends the parent conversation.
    expect(pending.prompts[0]).toContain('earlier question about the router');

    pending.settle('subagent output');
    const result = await running;

    expect(result.status).toBe('completed');
    expect(result.output).toBe('subagent output');
    expect(result.taskId).toMatch(/^agent-task-/);
    expect(harness.recordSubagentUsage).toHaveBeenCalledTimes(1);
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: result.taskId,
        subagentType: 'Explore',
        description: 'look around',
        model: 'test-model',
        status: 'completed',
        // 没有发起它的 tool call：这是插件自己起的后台任务，统计页要记到插件名下。
        origin: 'plugin',
        pluginId: 'test-plugin',
      }),
    );
    expect(harness.api.tasks.get(result.taskId)).toMatchObject({
      id: result.taskId,
      type: 'Explore',
      status: 'completed',
      result: 'subagent output',
      model: 'test-model',
      effort: 'medium',
    });
  });

  it('records tool-call delegations as delegations, not as plugin background work', async () => {
    const harness = createHarness();
    harness.api.registerType(exploreType());
    const caller = harness.api.caller({
      agent: harness.runtime,
      taskId: 'parent-task',
      toolCallId: 'call-1',
    }) as NonNullable<ReturnType<typeof harness.api.caller>>;

    const result = await harness.api.run({
      type: 'Explore',
      description: 'delegated run',
      prompt: 'look around',
      caller,
    });

    // 委派本身由插件提供，但这一笔是主对话派出去的活：统计页归到委派，
    // 而不是「插件后台请求」；pluginId 仍记下（子代理类型的提供者），
    // 好让界面把它挂在插件（父级）下面。
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: result.taskId,
        origin: 'delegation',
        initiatedByCallId: 'call-1',
        subagentType: 'Explore',
        pluginId: 'test-plugin',
      }),
    );
  });

  it('returns a failed result instead of throwing when the query fails', async () => {
    const harness = createHarness({
      query: async () => {
        throw new Error('boom');
      },
    });
    harness.api.registerType(exploreType());

    const result = await harness.api.run({ description: 'broken run', prompt: 'do the thing' });

    expect(result.status).toBe('failed');
    expect(result.output).toBe('');
    expect(result.error).toBe('boom');
    expect(harness.recordSubagentUsage).toHaveBeenCalledTimes(1);
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: result.taskId, status: 'failed', description: 'broken run' }),
    );
  });

  it('reports a partial result when the subagent hits maxTurns', async () => {
    const harness = createHarness({
      query: async () => {
        throw new AgentMaxTurnsError(3, 'half-way summary');
      },
    });
    harness.api.registerType(exploreType());

    const result = await harness.api.run({ description: 'long run', prompt: 'keep going', maxTurns: 3 });

    expect(result.status).toBe('partial');
    expect(result.output).toBe('half-way summary');
    expect(result.error).toContain('maximum of 3 turns');
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'partial', subagentType: 'Explore' }),
    );
    // 任务表要与 run 的结果一致：跑满轮次是「部分完成」，不是一次失败。
    expect(harness.taskManager.get(result.taskId, harness.runtime)?.status).toBe('partial');
    expect(harness.api.tasks.get(result.taskId)?.status).toBe('partial');
  });

  it('settles as killed when the caller aborts a running subagent', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType());
    const controller = new AbortController();

    const running = harness.api.run({
      description: 'cancelled run',
      prompt: 'stop when asked',
      signal: controller.signal,
    });
    await flushAsyncWork();
    expect(pending.prompts).toHaveLength(1);

    controller.abort();
    const result = await running;

    expect(result.status).toBe('killed');
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'killed', description: 'cancelled run' }),
    );
  });

  it('rejects unknown subagent types before creating a task', async () => {
    const harness = createHarness();
    harness.api.registerType(exploreType());

    await expect(harness.api.run({ type: 'Nope', description: 'x', prompt: 'y' })).rejects.toThrow(
      /Unknown subagent_type/,
    );

    expect(harness.createSubAgent).not.toHaveBeenCalled();
    expect(harness.taskManager.list(harness.runtime)).toEqual([]);
  });

  it('rejects types that require owned paths when none are given', async () => {
    const harness = createHarness();
    harness.api.registerType(exploreType({ requireOwnedPaths: true }));

    await expect(harness.api.run({ description: 'x', prompt: 'y' })).rejects.toThrow(/requires non-empty owned_paths/);
    expect(harness.taskManager.list(harness.runtime)).toEqual([]);
  });

  it('rejects owned paths for a read-only type', async () => {
    const harness = createHarness();
    harness.api.registerType(exploreType({ writeMode: 'none' }));

    await expect(
      harness.api.run({ description: 'x', prompt: 'y', ownedPaths: [fakePath('src', 'a.ts')] }),
    ).rejects.toThrow(/does not accept owned_paths/);
    expect(harness.taskManager.list(harness.runtime)).toEqual([]);
  });
});

describe('PluginSubagentHost background tasks', () => {
  it('starts a background task and reports it through tasks.list', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType());

    const handle = harness.api.background({ description: 'background run', prompt: 'work in the background' });

    expect(handle.taskId).toMatch(/^agent-task-/);
    expect(harness.api.tasks.list()).toEqual([
      expect.objectContaining({ id: handle.taskId, status: 'running', type: 'Explore', description: 'background run' }),
    ]);

    await flushAsyncWork();
    pending.settle('background output');

    await expect(handle.done).resolves.toMatchObject({ taskId: handle.taskId, status: 'completed' });
    expect(harness.api.tasks.list()).toEqual([
      expect.objectContaining({ id: handle.taskId, status: 'completed', result: 'background output' }),
    ]);
    await expect(handle.done).resolves.toMatchObject({ output: 'background output' });
  });

  it('scopes tasks.list/get to the plugin that spawned them', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    const first = harness.host.forPlugin('plugin-a');
    const second = harness.host.forPlugin('plugin-b');
    first.registerType(exploreType());

    const handle = first.background({ description: 'a task', prompt: 'work' });

    expect(first.tasks.list().map((task) => task.id)).toEqual([handle.taskId]);
    expect(second.tasks.list()).toEqual([]);
    expect(second.tasks.get(handle.taskId)).toBeNull();
    expect(second.tasks.kill(handle.taskId)).toBe(false);
    await expect(second.tasks.wait([handle.taskId], { timeoutMs: 0 })).rejects.toThrow(
      `Subagent task not found: ${handle.taskId}`,
    );

    expect(first.tasks.kill(handle.taskId)).toBe(true);
    await expect(handle.done).resolves.toMatchObject({ status: 'killed' });
  });

  it('waits for a task and never blocks on an already finished one', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType());

    const handle = harness.api.background({ description: 'waited task', prompt: 'work' });
    const waiting = harness.api.tasks.wait([handle.taskId]);
    await flushAsyncWork();
    pending.settle('waited output');

    await expect(waiting).resolves.toEqual([
      expect.objectContaining({ id: handle.taskId, status: 'completed', result: 'waited output' }),
    ]);
    await expect(harness.api.tasks.wait([handle.taskId], { timeoutMs: 10 })).resolves.toEqual([
      expect.objectContaining({ id: handle.taskId, status: 'completed' }),
    ]);
  });

  it('waits across owners in parallel and any returns all current snapshots', async () => {
    const firstPending = createPendingQuery();
    const secondPending = createPendingQuery();
    const harness = createHarness({ query: firstPending.query });
    const otherOwner = createRuntimeStub({ query: secondPending.query, taskOwnerId: 'other-owner' }).runtime;
    harness.api.registerType(exploreType());

    const slow = harness.api.background({ description: 'slow', prompt: 'slow work' });
    const fast = harness.api.background({ description: 'fast', prompt: 'fast work', caller: { owner: otherOwner } });
    await flushAsyncWork();

    const waiting = harness.api.tasks.wait([slow.taskId, fast.taskId], { waitMode: 'any', timeoutMs: 1_000 });
    secondPending.settle('fast output');
    const snapshots = await waiting;

    expect(snapshots).toEqual([
      expect.objectContaining({ id: slow.taskId, status: 'running' }),
      expect.objectContaining({ id: fast.taskId, status: 'completed', result: 'fast output' }),
    ]);
    // Stopping the wait does not cancel a task belonging to another owner.
    expect(harness.api.tasks.get(slow.taskId)?.status).toBe('running');
    harness.api.tasks.kill(slow.taskId);
    await expect(slow.done).resolves.toMatchObject({ status: 'killed' });
  });

  it('uses one overall timeout for tasks owned by different agents', async () => {
    const firstPending = createPendingQuery();
    const secondPending = createPendingQuery();
    const harness = createHarness({ query: firstPending.query });
    const otherOwner = createRuntimeStub({ query: secondPending.query, taskOwnerId: 'other-owner' }).runtime;
    harness.api.registerType(exploreType());

    const first = harness.api.background({ description: 'first', prompt: 'first work' });
    const second = harness.api.background({ description: 'second', prompt: 'second work', caller: { owner: otherOwner } });
    await flushAsyncWork();

    const startedAt = Date.now();
    await expect(harness.api.tasks.wait([first.taskId, second.taskId], { timeoutMs: 30 })).resolves.toEqual([
      expect.objectContaining({ id: first.taskId, status: 'running' }),
      expect.objectContaining({ id: second.taskId, status: 'running' }),
    ]);
    expect(Date.now() - startedAt).toBeLessThan(250);

    harness.api.tasks.kill(first.taskId);
    harness.api.tasks.kill(second.taskId);
    await Promise.all([first.done, second.done]);
  });

  it('cancels the wait across owners without cancelling either task', async () => {
    const firstPending = createPendingQuery();
    const secondPending = createPendingQuery();
    const harness = createHarness({ query: firstPending.query });
    const otherOwner = createRuntimeStub({ query: secondPending.query, taskOwnerId: 'other-owner' }).runtime;
    harness.api.registerType(exploreType());

    const first = harness.api.background({ description: 'first', prompt: 'first work' });
    const second = harness.api.background({ description: 'second', prompt: 'second work', caller: { owner: otherOwner } });
    await flushAsyncWork();
    const controller = new AbortController();
    const waiting = harness.api.tasks.wait([first.taskId, second.taskId], { signal: controller.signal });
    controller.abort();

    await expect(waiting).rejects.toThrow('await aborted');
    expect(harness.api.tasks.get(first.taskId)?.status).toBe('running');
    expect(harness.api.tasks.get(second.taskId)?.status).toBe('running');
    harness.api.tasks.kill(first.taskId);
    harness.api.tasks.kill(second.taskId);
    await Promise.all([first.done, second.done]);
  });
});

describe('PluginSubagentHost caller', () => {
  it('maps a tool context into a spawn caller', () => {
    const harness = createHarness();
    const { runtime } = harness;

    const caller = harness.api.caller({ agent: runtime, taskId: 'task-1', toolCallId: 'call-1' });

    expect(caller).toMatchObject({ taskId: 'task-1', toolCallId: 'call-1' });
    expect(caller?.owner).toBe(runtime);
    expect(Object.keys(caller ?? {})).toEqual(['owner', 'taskId', 'toolCallId']);

    expect(harness.api.caller(undefined)).toBeNull();
    expect(harness.api.caller(null)).toBeNull();
    expect(harness.api.caller('agent')).toBeNull();
    expect(harness.api.caller({})).toBeNull();
    // A plain tool context agent is not an AgentRuntime handle, so it is not forwarded.
    expect(harness.api.caller({ agent: { name: 'not-a-runtime' }, taskId: 'task-2' })).toEqual({ taskId: 'task-2' });
  });
});

describe('PluginSubagentHost path leases', () => {
  it('rejects a lease conflict before creating a task record or a subagent', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType({ writeMode: 'owned_paths' }));

    const first = harness.api.background({ description: 'first', prompt: 'edit a', ownedPaths: [fakePath('a')] });
    const spawned = harness.createSubAgent.mock.calls.length;

    await expect(
      harness.api.run({ description: 'second', prompt: 'edit a again', ownedPaths: [fakePath('a')] }),
    ).rejects.toThrow(/owned_paths conflict/);

    // 冲突在 prepareSpawn 里就拒绝：没有多余的任务记录，也没有白建一个子代理。
    expect(harness.createSubAgent.mock.calls.length).toBe(spawned);
    expect(harness.taskManager.list(harness.runtime).map((task) => task.id)).toEqual([first.taskId]);
  });

  it('rejects overlapping owned paths from one owner and allows disjoint ones', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType({ writeMode: 'owned_paths' }));

    const first = harness.api.background({ description: 'first', prompt: 'edit a', ownedPaths: [fakePath('a')] });

    // Overlap includes containment: claiming a subtree of a running lease conflicts too.
    expect(() =>
      harness.api.background({
        description: 'second',
        prompt: 'edit a again',
        ownedPaths: [fakePath('a', 'b.ts')],
      }),
    ).toThrow(/owned_paths conflict/);

    const disjoint = harness.api.background({ description: 'third', prompt: 'edit c', ownedPaths: [fakePath('c')] });
    expect(disjoint.taskId).not.toBe(first.taskId);
    expect(
      harness.api.tasks
        .list()
        .map((task) => task.id)
        .sort(),
    ).toEqual([first.taskId, disjoint.taskId].sort());

    // The lease is released once the aborted execution has actually exited.
    harness.api.tasks.kill(first.taskId);
    await flushAsyncWork();
    expect(() =>
      harness.api.background({ description: 'retry', prompt: 'edit a', ownedPaths: [fakePath('a')] }),
    ).not.toThrow();
  });
});

describe('desktop subagent restart', () => {
  it('associates a tool restart with its caller and rejects a different owner', async () => {
    const harness = createHarness();
    harness.api.registerType(exploreType());
    const original = await harness.api.run({ description: 'work', prompt: 'original' });
    const otherOwner = createRuntimeStub({ taskOwnerId: 'other-owner' }).runtime;
    expect(() => harness.api.tasks.restart(original.taskId, { owner: otherOwner, toolCallId: 'wrong-call' })).toThrow(/not found/);
    expect(() => harness.api.tasks.restart(original.taskId, { toolCallId: 'missing-owner' })).toThrow(/not found/);

    const caller = { owner: harness.runtime, taskId: 'current-parent', toolCallId: 'restart-call' };
    const replacement = harness.api.tasks.restart(original.taskId, caller);
    expect(harness.api.tasks.get(replacement)).toMatchObject({ initiatedByCallId: 'restart-call' });
    expect(harness.taskManager.get(replacement, harness.runtime)).toMatchObject({ parent_task_id: 'current-parent' });
    await harness.api.tasks.wait([replacement]);
    expect(harness.recordSubagentUsage).toHaveBeenCalledWith(expect.objectContaining({
      taskId: replacement, origin: 'delegation', initiatedByCallId: 'restart-call', pluginId: 'test-plugin',
    }));
  });

  it('restarts only the calling plugin’s task under its original owner', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    const otherOwner = createRuntimeStub({ query: pending.query, taskOwnerId: 'other-owner' }).runtime;
    const otherPlugin = harness.host.forPlugin('other-plugin');
    harness.api.registerType(exploreType());
    const first = harness.api.background({ description: 'work', prompt: 'original', caller: { owner: otherOwner } });
    await flushAsyncWork();
    expect(() => harness.api.tasks.restart(first.taskId)).toThrow(/running/);
    pending.fail(new Error('original failure'));
    await first.done;
    await flushAsyncWork();

    expect(() => otherPlugin.tasks.restart(first.taskId)).toThrow(/not found/);
    expect(() => harness.api.tasks.restart('missing')).toThrow(/not found/);
    const replacement = harness.api.tasks.restart(first.taskId);
    await flushAsyncWork();
    expect(replacement).not.toBe(first.taskId);
    expect(harness.api.tasks.get(replacement)?.status).toBe('running');
    expect(harness.taskManager.get(replacement, harness.runtime)).toBeUndefined();
    expect(harness.taskManager.get(replacement, otherOwner)).toBeTruthy();
    expect(pending.prompts.at(-1)).toContain('original failure');
    expect(pending.prompts.at(-1)).toContain('verify the current state');
    harness.api.tasks.kill(replacement);
    await flushAsyncWork();
  });

  it('accesses restored tasks only for their owner and plugin', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-subagent-restart-'));
    temporaryHomes.push({ path: home, previous: process.env.MICA_HOME });
    process.env.MICA_HOME = home;
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    const otherOwner = createRuntimeStub({ taskOwnerId: 'other-owner' }).runtime;
    const record = {
      id: 'restored-task', description: 'work', prompt: 'original', subagent_type: 'Explore',
      model: 'test-model', effort: 'medium' as const, status: 'failed' as const,
      pluginId: 'test-plugin', provider_id: 'test-provider', protocol: 'chat',
      started_at: new Date().toISOString(), error: 'failed before restore', execution_pending: false,
    };
    harness.taskManager.restore([record], harness.runtime);
    harness.taskManager.restore([{ ...record, id: 'other-owner-task' }], otherOwner);
    harness.api.registerType(exploreType());
    const otherPlugin = harness.host.forPlugin('other-plugin');

    expect(harness.api.tasks.list().map((task) => task.id)).toEqual([record.id]);
    expect(harness.api.tasks.list(otherOwner).map((task) => task.id)).toEqual(['other-owner-task']);
    expect(harness.api.tasks.get(record.id)?.status).toBe('failed');
    expect(harness.api.tasks.get('other-owner-task')).toBeNull();
    expect(() => harness.api.tasks.restart('other-owner-task')).toThrow(/not found/);
    expect(otherPlugin.tasks.list()).toEqual([]);
    expect(otherPlugin.tasks.get(record.id)).toBeNull();
    expect(() => otherPlugin.tasks.restart(record.id)).toThrow(/not found/);
    await expect(harness.api.tasks.wait([record.id])).resolves.toEqual([expect.objectContaining({ id: record.id })]);

    const replacement = harness.api.tasks.restart(record.id);
    await flushAsyncWork();
    expect(harness.api.tasks.get(replacement)?.status).toBe('running');
    expect(pending.prompts.at(-1)).toContain('failed before restore');
    harness.api.tasks.kill(replacement);
    await flushAsyncWork();
  });

  it('holds leases and blocks restart until delayed abort exits', async () => {
    let rejectQuery: (error: Error) => void = () => undefined;
    let aborted = false;
    const harness = createHarness({ query: (_prompt, options) => new Promise((_resolve, reject) => {
      rejectQuery = reject;
      options?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
    }) });
    harness.api.registerType(exploreType({ writeMode: 'owned_paths' }));
    const first = harness.api.background({ description: 'work', prompt: 'work', ownedPaths: [fakePath('delayed')] });
    await flushAsyncWork();
    harness.api.tasks.kill(first.taskId);
    expect(aborted).toBe(true);
    expect(() => harness.taskManager.restart(first.taskId, harness.runtime)).toThrow(/still stopping/);
    expect(() => harness.api.background({ description: 'other', prompt: 'work', ownedPaths: [fakePath('delayed')] })).toThrow(/conflict/);
    rejectQuery(new Error('aborted after cleanup'));
    await first.done;
    await flushAsyncWork();
    const restarted = harness.taskManager.restart(first.taskId, harness.runtime);
    await flushAsyncWork();
    harness.api.tasks.kill(restarted);
    rejectQuery(new Error('aborted after cleanup'));
    await flushAsyncWork();
  });

  it('restarts with the original model when the registered type changes', async () => {
    const harness = createHarness();
    const registration = harness.api.registerType(exploreType({ model: 'original-model' }));
    const first = harness.api.background({ description: 'work', prompt: 'work' });
    await first.done;
    await flushAsyncWork();
    registration.dispose();
    harness.api.registerType(exploreType({ model: 'different-model' }));
    const restarted = harness.taskManager.restart(first.taskId, harness.runtime);
    await flushAsyncWork();
    expect(harness.taskManager.get(restarted, harness.runtime)?.model).toBe('original-model');
    expect(harness.createSubAgent.mock.calls.at(-1)?.[0]).toMatchObject({ model: 'original-model' });
  });

  it('rejects a restart after the provider protocol changes', async () => {
    const provider = { id: 'provider-a', protocol: 'chat' };
    const harness = createHarness({ provider });
    harness.api.registerType(exploreType());
    const first = harness.api.background({ description: 'work', prompt: 'work' });
    await first.done;
    await flushAsyncWork();
    provider.protocol = 'responses';
    expect(() => harness.taskManager.restart(first.taskId, harness.runtime)).toThrow(/provider or protocol/);
    expect(harness.createSubAgent).toHaveBeenCalledTimes(1);
  });

  it('creates a new task with retained context and enforces owner and path leases', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({ query: pending.query });
    harness.api.registerType(exploreType({ writeMode: 'owned_paths' }));
    const first = harness.api.background({ description: 'work', prompt: 'original task', ownedPaths: [fakePath('a')] });
    await flushAsyncWork();
    harness.taskManager.appendTimeline(first.taskId, harness.runtime, { id: '1', kind: 'text', text: 'progress made' });
    expect(() => harness.taskManager.restart(first.taskId, harness.runtime)).toThrow(/running/);
    expect(() => harness.taskManager.restart(first.taskId, createRuntimeStub().runtime)).toThrow(/not found/);
    harness.api.tasks.kill(first.taskId);
    await flushAsyncWork();
    const blocker = harness.api.background({ description: 'block', prompt: 'block', ownedPaths: [fakePath('a')] });
    expect(() => harness.taskManager.restart(first.taskId, harness.runtime)).toThrow(/owned_paths conflict/);
    harness.api.tasks.kill(blocker.taskId);
    await flushAsyncWork();
    const restarted = harness.taskManager.restart(first.taskId, harness.runtime);
    await flushAsyncWork();
    expect(restarted).not.toBe(first.taskId);
    expect(pending.prompts.at(-1)).toContain('original task');
    expect(pending.prompts.at(-1)).toContain('progress made');
    expect(harness.taskManager.get(restarted, harness.runtime)?.owned_paths).toEqual([fakePath('a')]);
    expect(harness.taskManager.get(first.taskId, harness.runtime)?.status).toBe('killed');
  });

  it('builds the subagent skill index from the owner session visible skills', async () => {
    const pending = createPendingQuery();
    const harness = createHarness({
      query: pending.query,
      skills: [
        {
          name: 'visible-skill',
          description: '会话里可见的 skill',
          content: '正文',
          baseDir: '/tmp/visible-skill',
        },
      ],
    });
    harness.api.registerType(exploreType());

    const running = harness.api.run({ type: 'Explore', description: 'look around', prompt: 'inspect the repo' });
    await flushAsyncWork();

    const options = harness.createSubAgent.mock.calls[0]?.[0] as { systemPrompt?: string };
    // 子代理与父会话拿到同一份 skill 索引：父会话关掉默认注入的 skill 不会在子代理这边又出现
    expect(options.systemPrompt).toContain('visible-skill');

    pending.settle('done');
    await running;
  });
});
