import type { PluginContext } from '@packages/mica-plugin/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import type {
  RuntimeInput,
  RuntimeInputReceivedHookEvent,
  RuntimeTurnAfterHookEvent,
} from '@packages/mica-runtime/index.js';

export default function setupMessageQueue(ctx: PluginContext): void {
  const runtime = ctx.runtime;
  const queue = runtime?.queue;
  if (!runtime || !queue) throw new Error('message-queue requires ctx.runtime.queue');

  const inputDisposable = ctx.hooks.on<RuntimeInputReceivedHookEvent>(
    'input:received',
    async (event) => {
      if (event.isCommand) return;
      // `ifIdle` 的提交（延迟生成的自动消息）从不排队：guard 是异步的，读到这里的这一刻
      // 可能已经有一轮在跑（用户自己发的那条先起了），这时唯一正确的做法是拒绝，而不是
      // 把它塞进队列、等别人的一轮结束后突然出现。
      if (event.gate?.ifIdle) {
        return queue.isBusy(event.owner) ? { action: 'block' as const, reason: 'busy' } : undefined;
      }
      if (!queue.isBusy(event.owner)) return;

      const queueMode = event.input.queueMode ?? 'after_turn';
      const queuedInput: RuntimeInput = event.input.queueMode ? event.input : { ...event.input, queueMode };
      // 入队前的最后一次准入检查：从这里到 `enqueue` 之间没有 await，问到的就是入队时的
      // 结论——提交方的历史已经变了就别留一条等着发的消息。
      if (!micaRuntime.passesSubmitGate(event.gate)) {
        return { action: 'block' as const, reason: 'changed' };
      }
      const queued = queue.enqueue(event.owner, queuedInput);
      if (!queued) {
        ctx.events.publish({
          type: 'notification',
          level: 'warn',
          message: '已有一条排队消息，等待发送或重新编辑',
          owner: event.owner,
        });
        // 排不进去就是没接受：回 `handled` 会让提交方拿到 ok，以为这条消息已经排在队列里
        // 等着发，实际上它被单槽队列丢掉了（自动消息尤其隐蔽——界面什么都不显示）。
        return { action: 'block' as const, reason: 'queue_full' };
      }

      ctx.events.publish({
        type: 'queue:changed',
        pendingInputs: queue.list(event.owner),
        owner: event.owner,
      });

      return { action: 'handled' as const, reason: 'queued' };
    },
    { pluginId: ctx.pluginId, priority: -100 },
  );
  ctx.onDispose(() => inputDisposable.dispose());

  const turnAfterDisposable = ctx.hooks.on<RuntimeTurnAfterHookEvent>(
    'turn:after',
    async (event) => {
      if (queue.isBusy(event.owner)) return;
      // Only auto-deliver after a successfully completed turn. When the turn
      // failed or was aborted, keep the queued input pending so the user can
      // still retract it (shift + left to re-edit); the next completed turn
      // delivers it. Auto-firing right after a failed/aborted turn steals the
      // retract window and can cascade provider failures.
      if (event.outcome !== 'completed') return;

      const next = queue.dequeue(event.owner);
      ctx.events.publish({
        type: 'queue:changed',
        pendingInputs: queue.list(event.owner),
        owner: event.owner,
      });
      if (!next) return;
      await runtime.submit(next.text, { source: 'plugin', displayText: next.displayText });
    },
    { pluginId: ctx.pluginId, priority: 100 },
  );
  ctx.onDispose(() => turnAfterDisposable.dispose());
}
