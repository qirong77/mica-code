import type {
  PluginContext,
  PluginIdleCompactOptions,
  PluginIdleCompactOutcome,
  PluginTurnPrepareEvent,
} from '@packages/mica-plugin/index.js';
import { formatTokenCount } from '@packages/mica-common/format.js';
import type { OperationOutcome } from '@packages/mica-diagnostics/operation.js';
import { readAutoCompactSettings, reachesThreshold } from './autoCompact.js';

type CompactHistory = NonNullable<NonNullable<PluginContext['agent']>['compactIdleHistory']>;
/** 压缩落盘前那一刻的回调：结果写进同一次提交的会话快照。 */
type CompactAfterApply = NonNullable<PluginIdleCompactOptions['afterApply']>;

function isCancellation(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'AgentAbortError');
}

/**
 * 会话压缩：右键菜单提供三种明确的手动方式，自动路径只做一件事：
 * 下一轮发送前，达到绝对 token 阈值时清理工具结果。
 */
export default function setup(ctx: PluginContext): void {
  const compact = ctx.agent?.compactIdleHistory;
  const menu = ctx.sessionMenu;
  if (!compact || !menu) {
    ctx.health.report({
      issueKey: 'dependency:host',
      level: 'warn',
      message: '宿主没有提供会话历史压缩或会话菜单能力，会话压缩不可用',
      hint: '需要带会话菜单的常驻宿主（桌面端或 mica app-server --session-menu-host）',
    });
    return;
  }

  const settings = () => readAutoCompactSettings(ctx.settings?.get?.() ?? {});

  const summarize = async (transcript: string, prompt: string, signal?: AbortSignal): Promise<string> => {
    if (!ctx.llm) throw new Error('当前宿主没有模型接口');
    const result = await ctx.llm.request({
      purpose: '会话压缩摘要',
      system: prompt,
      user: transcript,
      timeoutMs: 120_000,
      signal,
    });
    if (!result.text.trim()) throw new Error('摘要请求返回了空内容');
    return result.text;
  };

  /**
   * turn:prepare 发生在保存新用户输入之前：上一轮已经结束，下一轮正要发送。
   * 因此自动压缩不会打断当前任务，也不会把当前新任务算进待清理的历史。
   */
  const prepare = ctx.hooks.on<PluginTurnPrepareEvent>('turn:prepare', async (event) => {
    if (event.inputSource !== 'ui' || event.previousTurnState !== 'completed') return;
    const { enabled, thresholdTokens } = settings();
    if (!enabled) return;
    const contextTokens = event.contextTokens();
    if (!reachesThreshold(contextTokens, thresholdTokens)) return;

    try {
      const outcome = await event.compactHistory({ mode: 'quick', clearToolResultsOnly: true });
      ctx.logger.info('compact.auto-quick', {
        status: outcome.status,
        thresholdTokens,
        contextTokens,
        ...(outcome.status === 'applied'
          ? { beforeTokens: outcome.beforeTokens, afterTokens: outcome.afterTokens, savedTokens: outcome.savedTokens }
          : { reason: outcome.reason }),
      });
    } catch (error) {
      if (isCancellation(error)) return;
      const message = error instanceof Error ? error.message : String(error);
      // 自动维护失败不阻塞新任务发送；下一次发送仍可重试。
      ctx.logger.warn('compact.auto-quick-failed', { message, thresholdTokens });
      ctx.ui?.notice(`自动快速压缩未生效：${message}。这一轮照常发送。`, {
        status: 'warning',
        variant: 'compact',
      });
    }
  });
  ctx.onDispose(() => prepare.dispose());

  /**
   * 压缩结果同时落成一条会话 notice。
   *
   * 菜单回包只活在页面里：历史一重载（压缩自己就会重载一次）本地那条提示就没了，用户
   * 只看到数字变了、不知道刚才压掉了什么。notice 落在会话里，跟着历史一起保存，重开
   * 会话还在；`afterApply` 让它在压缩落盘的同一次提交里写下去，压缩失败时一起撤回。
   */
  const recordResult = (message: string) => {
    ctx.ui?.notice(message, { variant: 'compact', status: 'success', command: 'session-compact' });
  };

  const runManualCompact = ({ action }: { action: string }) => {
    if (action !== 'compact' && action !== 'compact-strong' && action !== 'compact-model') {
      return { outcome: 'declined' as const, code: 'unknown_action', message: `未知动作：${action}` };
    }
    if (action === 'compact') {
      return report(
        (afterApply) => compact({ mode: 'quick', clearToolResultsOnly: true, afterApply }),
        '快速压缩',
        '没有可清理的工具结果',
        recordResult,
      );
    }
    if (action === 'compact-strong') {
      return report(
        (afterApply) => compact({ mode: 'quick', afterApply }),
        '快速强力压缩',
        '没有可聚合的工具过程',
        recordResult,
      );
    }
    if (!ctx.llm?.configured()) {
      return {
        outcome: 'skipped' as const,
        code: 'llm_unconfigured',
        message: '模型压缩未配置摘要模型，请先在插件设置中选择模型',
      };
    }
    return report(
      (afterApply) => compact({ mode: 'model', summarize, afterApply }),
      '模型压缩',
      '没有适合模型压缩的历史',
      recordResult,
    );
  };
  menu.register({ run: runManualCompact });

  ctx.health.report({
    issueKey: 'dependency:host',
    level: 'ok',
    message: '会话压缩已就绪：右键提供快速、强力、模型三种压缩；自动入口只清理工具结果',
  });
}

/** 一次压缩的结论：落进会话的那条提示与菜单回包用同一句话。 */
function compactMessage(
  label: string,
  result: { beforeTokens: number; afterTokens: number; savedTokens: number },
): string {
  const show = (tokens: number) => formatTokenCount(tokens, { roundedThousands: true });
  return `${label}完成：${show(result.beforeTokens)} → 约 ${show(result.afterTokens)}（清掉 ${show(result.savedTokens)}）`;
}

/** 菜单动作没有别的地方可以说结果，这里的一句话就是全部反馈。 */
async function report(
  run: (afterApply: CompactAfterApply) => ReturnType<CompactHistory>,
  label: string,
  emptyMessage: string,
  record: (message: string) => void,
): Promise<{ message: string } & OperationOutcome> {
  let outcome: PluginIdleCompactOutcome;
  // 落盘那一刻写下的那句话；成功时它就是回包正文，两边不会各说各的。
  let recorded = '';
  try {
    outcome = await run((result) => {
      recorded = compactMessage(label, result);
      record(recorded);
    });
  } catch (error) {
    const cancelled = isCancellation(error);
    return {
      outcome: cancelled ? 'cancelled' : 'error',
      code: cancelled ? 'aborted' : 'compact_failed',
      message: `${label}失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (outcome.status === 'skipped' && outcome.reason === 'no-gain')
    return { outcome: 'skipped', code: 'no_gain', message: '预计无法节省上下文，已保留原历史' };
  if (outcome.status === 'skipped' && outcome.reason === 'changed')
    return { outcome: 'skipped', code: 'changed', message: '会话已改变，本次压缩已取消' };
  if (outcome.status === 'skipped')
    return {
      outcome: outcome.reason === 'busy' ? 'busy' : 'skipped',
      code: outcome.reason === 'busy' ? 'session_busy' : 'empty',
      message: outcome.reason === 'busy' ? '这条会话正忙，等这一轮结束再压' : emptyMessage,
    };
  return {
    outcome: 'success',
    code: 'applied',
    message: recorded || compactMessage(label, outcome),
  };
}
