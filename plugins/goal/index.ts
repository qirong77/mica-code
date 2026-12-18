import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { Text } from '@anthropic/ink';
import { atom } from 'nanostores';
import { micaUi } from '@packages/mica-ui/index.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { RuntimeTurnAfterHookEvent, RuntimeTurnBeforeHookEvent } from '@packages/mica-runtime/index.js';
import { command, describe, HELP, labels, limits, live, progress, restore, transition, type Goal } from './state.js';
import { AUDIT } from './evaluation.js';
import { GoalRun } from './GoalRun.js';
import { panel } from './panel.js';

export default function setup(ctx: PluginContext): void {
  if (ctx.agent?.mode !== 'session') return;
  const active = new Map<object, { run: GoalRun; input: object; key: string }>();
  const version = atom(0);
  const refresh = () => version.set(version.get() + 1);
  const current = () => ctx.session!.captureOwner!() as object;
  const read = (owner = current()): { goal?: Goal; key?: string } => {
    const entry = active.get(owner);
    if (entry) return { goal: entry.run.snapshot(), key: entry.key };
    return { goal: restore(ctx.sessionState!.get(owner)) };
  };
  const keep = (subscription: { dispose(): void }) => ctx.onDispose(() => subscription.dispose());
  const notify = (text: string, owner: object, status: 'info' | 'success' | 'warning' | 'error' = 'info') => {
    if (!text || !ctx.ui?.notice) return text;
    try {
      ctx.ui.notice(text, { variant: 'compact', command: '/goal', status, owner });
      return '';
    } catch (error) {
      ctx.logger?.warn('goal:notice-failed', { error: error instanceof Error ? error.message : String(error) });
      return text;
    }
  };
  keep(
    ctx.subagents!.registerType({
      name: 'GoalReviewer',
      description: '独立检查目标与实际产物',
      systemPrompt: AUDIT,
      contextModeDefault: 'none',
      writeMode: 'none',
      strictTools: true,
      maxTurns: 6,
      allowedTools: ['read_file', 'list_files', 'grep_search'],
    }),
  );
  keep(
    ctx.hooks.on<RuntimeTurnBeforeHookEvent>(
      'turn:before',
      (event) => {
        const { input, owner, control } = event;
        if (!owner || (input.source !== 'ui' && input.source !== 'command')) return;
        const cmd = command(input.source === 'command' ? (input.displayText ?? input.text) : input.text);
        if (!cmd) return;
        if (!control) throw new Error('当前宿主没有提供本轮验收控制。');
        let previous: Goal | undefined;
        try {
          previous = read(owner).goal;
        } catch (error) {
          if (cmd.action !== 'start') {
            const reply = notify(String(error), owner, 'error');
            control({ prepare: async () => ({ reply }) });
            return;
          }
        }
        const result = transition(cmd, previous, limits(ctx.sessionSettings!.get(owner)));
        if ('reply' in result) {
          const reply = notify(result.reply, owner, result.save ? 'success' : 'info');
          control({ prepare: async () => ({ reply }) });
          if (result.save) ctx.sessionState!.set(result.save, owner);
          refresh();
          return;
        }
        const run = new GoalRun(ctx, owner, result.run, refresh);
        const interrupt = control(run);
        active.set(owner, { run, input, key: randomUUID() });
        run.attach(interrupt);
      },
      { pluginId: ctx.pluginId, failPolicy: 'stop' },
    ),
  );
  // Abort/error hooks run before their checkpoint. Never start work in turn:after.
  const finish = (input: object, reason?: string) => {
    for (const [owner, entry] of active) {
      if (entry.input !== input) continue;
      entry.run.close(reason);
      active.delete(owner);
      refresh();
    }
  };
  for (const [name, reason] of [
    ['turn:abort', '运行已中断，请确认当前进度后恢复。'],
    ['turn:error', '运行出错，请检查错误记录后恢复。'],
  ] as const) {
    keep(ctx.hooks.on<{ input: object }>(name, ({ input }) => finish(input, reason), { pluginId: ctx.pluginId }));
  }
  keep(
    ctx.hooks.on<RuntimeTurnAfterHookEvent>('turn:after', ({ input }) => finish(input), {
      pluginId: ctx.pluginId,
      priority: -200,
    }),
  );
  ctx.onDispose(() => {
    for (const { run } of active.values()) run.close('宿主已退出，可手动恢复目标。');
    active.clear();
  });

  const execute = async (args: string, token?: string) => {
    const owner = current();
    const displayText = `/goal ${args}`.trim();
    const cmd = command(displayText)!;
    const entry = active.get(owner);
    if (entry) {
      if (cmd.action === 'stop' || cmd.action === 'pause') {
        const cancel = cmd.action === 'stop';
        entry.run.stop(cancel ? 'cancelled' : 'paused', cancel ? '用户已停止目标。' : '用户已暂停目标。');
        return cancel ? '已停止目标' : '已暂停目标';
      }
      if (cmd.action === 'status') return describe(entry.run.goal);
      if (cmd.action === 'help') return HELP;
      if (cmd.action !== 'edit' || !cmd.text) return '已有运行中的目标。可以直接补充要求、修改或暂停。';
      const submitted = await ctx.runtime!.submit(`更新目标 ${cmd.text}`, {
        source: 'command',
        displayText,
        queueMode: 'after_iteration',
        shouldSubmit: () => current() === owner && active.get(owner) === entry && live(entry.run.goal.phase),
      });
      if (!submitted.ok) throw new Error('修改未提交，请检查目标状态和排队消息。');
      return '修改已排队';
    }
    // The visible command is retained by both hosts. The TUI must not parse its own submission recursively.
    const result = await ctx.runtime!.submit(`Goal · ${args || 'status'}`, {
      source: 'command',
      displayText,
      ifIdle: true,
      shouldSubmit: () => {
        if (current() !== owner) return false;
        if (!token) return true;
        const goal = read(owner).goal;
        return token === `${goal?.id}.${goal?.revision}`;
      },
    });
    if (!result.ok)
      throw new Error(
        result.reason === 'changed' ? '会话或目标已更新，请查看最新进度。' : '会话正忙或不可用，未执行目标操作。',
      );
    return '';
  };
  keep(
    ctx.commands.register({
      name: 'goal',
      description: '运行并独立验收目标',
      scope: 'local-only',
      allowDuringTurn: true,
      completionItems: ['status', 'pause', 'resume', 'edit', 'stop', 'help'].map((arg, index) => ({
        arg,
        description: ['查看进度', '暂停', '恢复并重新核对', '更新目标', '停止', '帮助'][index],
      })),
      pluginId: ctx.pluginId,
      async handler(_command, args) {
        const message = await execute(args.trim());
        if (message) {
          const fallback = notify(message, current());
          if (fallback) ctx.ui?.showMessage(fallback, 10000);
        }
        return { ok: true };
      },
    }),
  );
  const registration = ctx.desktop?.panel?.(panel(read, execute));
  if (registration) keep(registration);
  if (ctx.ui?.status) {
    function GoalStatus() {
      micaUi.useScheduleState(version);
      const goal = active.get(current())?.run.goal;
      if (!goal || !live(goal.phase)) return null;
      return createElement(
        Text,
        { wrap: 'truncate-end' },
        `Goal · ${labels[goal.phase]} · ${progress(goal)}  ${goal.objective}`,
      );
    }
    ctx.ui.status.upsert({ id: 'goal.progress', component: GoalStatus });
    ctx.onDispose(() => {
      ctx.ui?.status?.remove('goal.progress');
    });
  }
}
