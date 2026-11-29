import { describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type { RuntimeInput } from '@packages/mica-runtime/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import setupMessageQueue from './message-queue.js';

describe('message-queue', () => {
  it('queues busy input for the event owner and defaults to after-turn delivery', async () => {
    const owner = { id: 'owner' };
    const activeOwner = { id: 'active-owner' };
    const harness = createHarness({ busyOwner: owner });
    const input = micaRuntime.createRuntimeInput('background follow-up');

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
    });

    expect(result).toMatchObject({ handled: true, blocked: false, reason: 'queued' });
    expect(harness.queue.enqueue).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({ ...input, queueMode: 'after_turn' }),
    );
    expect(harness.queue.enqueue).not.toHaveBeenCalledWith(activeOwner, input);
    expect(harness.queues.get(owner)).toEqual([expect.objectContaining({ ...input, queueMode: 'after_turn' })]);
    expect(harness.queues.get(activeOwner)).toBeUndefined();
    // 排队成功后只发布 queue:changed 驱动 waiting queue 行，
    // 不再重复发 info notice（waiting 行已包含 queueMode 与重新编辑提示）。
    expect(harness.published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'queue:changed',
          pendingInputs: [expect.objectContaining({ ...input, queueMode: 'after_turn' })],
          owner,
        }),
      ]),
    );
    expect(harness.published).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'notification',
          level: 'info',
          owner,
        }),
      ]),
    );
  });

  it('preserves explicit after-iteration delivery', async () => {
    const owner = { id: 'owner' };
    const harness = createHarness({ busyOwner: owner });
    const input = micaRuntime.createRuntimeInput('iteration follow-up', 'ui', { queueMode: 'after_iteration' });

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
    });

    expect(result).toMatchObject({ handled: true, blocked: false, reason: 'queued' });
    expect(harness.queue.enqueue).toHaveBeenCalledWith(owner, input);
    expect(harness.queues.get(owner)).toEqual([input]);
  });

  it('refuses the second pending input for the same owner instead of pretending it queued', async () => {
    const owner = { id: 'owner' };
    const firstInput = micaRuntime.createRuntimeInput('first follow-up');
    const harness = createHarness({ busyOwner: owner, initialQueues: [[owner, [firstInput]]] });
    const input = micaRuntime.createRuntimeInput('second follow-up', 'ui', { queueMode: 'after_turn' });

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
    });

    // 排不进去就没接受：回 `handled` 会让提交方（尤其是自动消息）以为它在排队等着发。
    expect(result).toMatchObject({ handled: false, blocked: true, reason: 'queue_full' });
    expect(harness.queue.enqueue).toHaveBeenCalledWith(owner, input);
    expect(harness.queues.get(owner)).toEqual([firstInput]);
    expect(harness.published).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'queue:changed' })]),
    );
    expect(harness.published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'notification',
          level: 'warn',
          owner,
        }),
      ]),
    );
  });

  it('refuses an ifIdle submission instead of queueing it', async () => {
    const owner = { id: 'owner' };
    const harness = createHarness({ busyOwner: owner });
    const input = micaRuntime.createRuntimeInput('automatic handoff', 'plugin');

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
      // guard 是异步的：读到这一刻已经有一轮在跑了，这条自动消息只能被拒绝。
      gate: { ifIdle: true },
    });

    expect(result).toMatchObject({ handled: false, blocked: true, reason: 'busy' });
    expect(harness.queue.enqueue).not.toHaveBeenCalled();
    expect(harness.queues.get(owner)).toBeUndefined();
    expect(harness.published).toEqual([]);
  });

  it('lets an ifIdle submission through untouched when the session is idle', async () => {
    const owner = { id: 'owner' };
    const harness = createHarness();
    const input = micaRuntime.createRuntimeInput('automatic handoff', 'plugin');

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
      gate: { ifIdle: true },
    });

    // 空闲就该由宿主自己开一轮，不进队列。
    expect(result).toMatchObject({ handled: false, blocked: false });
    expect(harness.queue.enqueue).not.toHaveBeenCalled();
    expect(harness.published).toEqual([]);
  });

  it('checks shouldSubmit right before the synchronous enqueue and refuses with changed', async () => {
    const owner = { id: 'owner' };
    const harness = createHarness({ busyOwner: owner });
    const input = micaRuntime.createRuntimeInput('automatic follow-up', 'plugin', { queueMode: 'after_iteration' });
    const order: string[] = [];
    harness.queue.enqueue.mockImplementation(() => {
      order.push('enqueue');
      return true;
    });

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
      // 入口那次通过，入队那一次发现历史已经变了。
      gate: {
        shouldSubmit: () => {
          order.push('shouldSubmit');
          return false;
        },
      },
    });

    expect(result).toMatchObject({ handled: false, blocked: true, reason: 'changed' });
    expect(order).toEqual(['shouldSubmit']);
    expect(harness.queues.get(owner)).toBeUndefined();
    expect(harness.published).toEqual([]);
  });

  it('asks the enqueue-time gate exactly once per queued input', async () => {
    const owner = { id: 'owner' };
    const harness = createHarness({ busyOwner: owner });
    const input = micaRuntime.createRuntimeInput('automatic follow-up', 'plugin');
    const order: string[] = [];
    harness.queue.enqueue.mockImplementation(() => {
      order.push('enqueue');
      return true;
    });
    const shouldSubmit = vi.fn(() => {
      order.push('shouldSubmit');
      return true;
    });

    const result = await harness.hooks.guard('input:received', {
      input,
      isCommand: false,
      owner,
      gate: { shouldSubmit },
    });

    expect(result).toMatchObject({ handled: true, reason: 'queued' });
    expect(shouldSubmit).toHaveBeenCalledTimes(1);
    // 检查紧挨着入队：中间没有任何 await，问到的结论就是入队时的结论。
    expect(order).toEqual(['shouldSubmit', 'enqueue']);
  });

  it('dequeues and submits after-turn input for the turn owner', async () => {
    const owner = { id: 'owner' };
    const next = micaRuntime.createRuntimeInput('queued follow-up', 'ui', {
      queueMode: 'after_turn',
      displayText: 'Queued follow-up',
    });
    const harness = createHarness({ initialQueues: [[owner, [next]]] });

    await harness.hooks.emit('turn:after', {
      owner,
      input: micaRuntime.createRuntimeInput('current turn'),
      elapsedMs: 10,
      hasError: false,
      outcome: 'completed',
    });

    expect(harness.queue.dequeue).toHaveBeenCalledWith(owner);
    expect(harness.queue.list).toHaveBeenCalledWith(owner);
    expect(harness.published).toContainEqual({ type: 'queue:changed', pendingInputs: [], owner });
    expect(harness.submit).toHaveBeenCalledWith(next.text, {
      source: 'plugin',
      displayText: next.displayText,
    });
  });

  it.each(['error', 'aborted'] as const)(
    'keeps the queued input pending when the turn %s so it can still be re-edited',
    async (outcome) => {
      const owner = { id: 'owner' };
      const next = micaRuntime.createRuntimeInput('queued follow-up', 'ui', {
        queueMode: 'after_turn',
        displayText: 'Queued follow-up',
      });
      const harness = createHarness({ initialQueues: [[owner, [next]]] });

      await harness.hooks.emit('turn:after', {
        owner,
        input: micaRuntime.createRuntimeInput('current turn'),
        elapsedMs: 10,
        hasError: outcome === 'error',
        outcome,
      });

      expect(harness.queue.dequeue).not.toHaveBeenCalledWith(owner);
      expect(harness.submit).not.toHaveBeenCalled();
      expect(harness.queues.get(owner)).toEqual([next]);
    },
  );
});

function createHarness(
  options: {
    busyOwner?: unknown;
    initialQueues?: Array<[unknown, RuntimeInput[]]>;
  } = {},
) {
  const hooks = new micaPlugin.HookRegistry();
  const queues = new Map<unknown, RuntimeInput[]>(options.initialQueues ?? []);
  const published: unknown[] = [];
  const submit = vi.fn(async () => ({ accepted: true }));
  const queue = {
    isBusy: vi.fn((owner: unknown) => owner === options.busyOwner),
    enqueue: vi.fn((owner: unknown, input: RuntimeInput) => {
      if ((queues.get(owner)?.length ?? 0) >= 1) return false;
      queues.set(owner, [...(queues.get(owner) ?? []), input]);
      return true;
    }),
    dequeue: vi.fn((owner: unknown) => queues.get(owner)?.shift() ?? null),
    list: vi.fn((owner: unknown) => [...(queues.get(owner) ?? [])]),
  };

  setupMessageQueue({
    pluginId: 'test.messageQueue',
    hooks,
    runtime: { queue, submit },
    events: {
      publish: vi.fn((event: unknown) => published.push(event)),
    },
    onDispose: vi.fn(),
  } as unknown as PluginContext);

  return { hooks, published, queue, queues, submit };
}
