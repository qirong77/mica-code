import type { TurnPolicy } from '@packages/mica-common/index.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { EVALUATE, Evidence, guidance, plan, PLAN, evaluate } from './evaluation.js';
import { clip, command, describe, live, MAX_OBJECTIVE, record, type Goal, type Phase } from './state.js';

export class GoalRun implements TurnPolicy {
  private readonly start = Date.now();
  private readonly base: Pick<Goal, 'elapsed' | 'rounds' | 'requests'>;
  private evidence = new Evidence();
  private readonly sessionId: string | undefined;
  private lastProgress = 0;
  private stalls = 0;
  private repeatedTools = 0;
  readonly checkpointOnStart = true;
  private timer?: ReturnType<typeof setTimeout>;
  private interrupt?: () => void;
  private audit = '';
  private rejected = '';
  private closed = false;
  private overflow = false;
  constructor(
    private readonly ctx: PluginContext,
    readonly owner: object,
    readonly goal: Goal,
    private readonly refresh: () => void,
  ) {
    this.base = { elapsed: goal.elapsed, rounds: goal.rounds, requests: goal.requests };
    this.sessionId = ctx.session!.describe(owner)?.id;
  }
  attach(interrupt: () => void) {
    this.interrupt = interrupt;
    this.timer = setTimeout(() => {
      this.stop('paused', '达到时间预算，已中断当前请求。');
      this.reply(describe(this.goal), 'warning');
    }, this.goal.limits.minutes * 60000);
    this.timer.unref?.();
    this.save();
  }
  snapshot(): Goal {
    return live(this.goal.phase)
      ? { ...this.goal, elapsed: this.base.elapsed + Math.max(0, Date.now() - this.start) }
      : this.goal;
  }
  private save() {
    if (this.closed || this.ctx.session!.describe(this.owner)?.id !== this.sessionId) return;
    this.goal.elapsed = this.base.elapsed + Math.max(0, Date.now() - this.start);
    this.goal.revision++;
    this.ctx.sessionState!.set(structuredClone(this.goal), this.owner);
    this.refresh();
  }
  private end(phase: Phase, reason: string) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.goal.phase = phase;
    this.goal.reason = clip(reason, 480);
    this.save();
  }
  stop(phase: 'paused' | 'cancelled', reason: string) {
    if (this.closed || !live(this.goal.phase)) return;
    this.end(phase, reason);
    this.interrupt?.();
  }
  close(reason?: string) {
    clearTimeout(this.timer);
    if (reason && (live(this.goal.phase) || this.goal.phase === 'achieved')) this.end('paused', reason);
    this.closed = true;
  }
  private remaining() {
    return this.goal.limits.rounds - (this.goal.rounds - this.base.rounds);
  }
  private exceeded() {
    if (Date.now() - this.start >= this.goal.limits.minutes * 60000) return '已达到时间预算。';
    return '';
  }
  /** 会话里显示为一条标准 notice；宿主没有 notice 通道时退回本地答复。 */
  private reply(text: string, status: 'info' | 'success' | 'warning' | 'error' = 'info') {
    if (!text || !this.ctx.ui?.notice) return text;
    try {
      this.ctx.ui.notice(text, { variant: 'compact', command: '/goal', status, owner: this.owner });
      return '';
    } catch (error) {
      this.ctx.logger?.warn('goal:notice-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return text;
    }
  }
  limit() {
    if (!live(this.goal.phase)) return '';
    const reason = this.exceeded();
    if (!reason) return undefined;
    this.end('paused', reason);
    return this.reply(describe(this.goal), 'warning');
  }
  private pendingInput() {
    return this.ctx.runtime?.queue
      ?.list(this.owner)
      .some((i) => (i.source === 'ui' || i.source === 'command') && i.queueMode === 'after_iteration');
  }
  private ensureActive(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed || !live(this.goal.phase) || this.ctx.session!.describe(this.owner)?.id !== this.sessionId) {
      throw new DOMException('目标已停止或已切换会话', 'AbortError');
    }
  }
  private async structured<T>(
    purpose: string,
    system: string,
    input: unknown,
    signal: AbortSignal,
    parse: (text: string) => T,
  ) {
    for (let attempt = 0; attempt < 2; attempt++) {
      this.ensureActive(signal);
      if (this.exceeded()) throw new Error('已达到时间预算');
      const { text } = await this.ctx.llm!.request({
        owner: this.owner,
        purpose,
        system,
        user: JSON.stringify(input) + (attempt ? '\n上一次输出格式无效，请严格按规定结构只给完整 JSON。' : ''),
        signal,
        timeoutMs: 120000,
      });
      this.ensureActive(signal);
      try {
        const value = parse(text);
        this.ctx.health.clear('evaluation');
        return value;
      } catch {
        /* One format repair, never accept an unparseable verdict. */
      }
    }
    throw new Error('验收模型未返回可核对的结构化结果');
  }
  private unavailable(signal: AbortSignal) {
    this.ensureActive(signal);
    const limited = this.limit();
    if (limited !== undefined) return limited;
    const message = '规划或验收请求失败，未判定通过。请检查 Goal 模型配置、网络和响应格式。';
    this.ctx.health.report({
      issueKey: 'evaluation',
      level: 'warn',
      message,
      hint: '检查后使用 /goal resume 重试。',
    });
    this.end('paused', message);
    return this.reply(describe(this.goal), 'warning');
  }
  async prepare(signal: AbortSignal) {
    const g = this.goal;
    const limited = this.limit();
    if (limited !== undefined) return { reply: limited };
    this.ensureActive(signal);
    if (g.requests - this.base.requests >= g.limits.requests) this.end('paused', '达到主请求次数上限。');
    if (this.repeatedTools >= 4) this.end('paused', '连续四批工具调用没有新的结果。请补充线索后恢复。');
    if (this.overflow) this.end('paused', '补充内容过长，已保留在对话中。请用 /goal edit 精简目标后继续。');
    if (!live(g.phase)) return { reply: this.reply(describe(g), 'warning') };
    if (!g.checks.length) {
      try {
        const recent = this.ctx
          .session!.messages(this.owner)
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .slice(-6)
          .map(({ role, content }) => ({
            role,
            text: clip(
              typeof content === 'string'
                ? content
                : content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
              1600,
            ),
          }));
        g.checks = await this.structured('Goal 规划', PLAN, { objective: g.objective, recent }, signal, plan);
      } catch {
        return { reply: this.unavailable(signal) };
      }
      g.phase = 'running';
      this.save();
      return { checkpoint: true };
    }
    g.requests++;
    this.save();
    return {
      instruction:
        guidance(g, this.remaining()) + (this.rejected ? `\n上一次待修改的草稿（只作参考）\n${this.rejected}` : ''),
    };
  }
  tools(results: Parameters<NonNullable<TurnPolicy['tools']>>[0]) {
    const count = this.evidence.distinct;
    for (const result of results) this.evidence.add(result);
    this.repeatedTools = count === this.evidence.distinct ? this.repeatedTools + 1 : 0;
    this.save();
  }
  steer(text: string) {
    if (this.closed || !live(this.goal.phase)) return;
    const cmd = command(text);
    if (cmd?.action === 'stop' || cmd?.action === 'pause') {
      this.end(cmd.action === 'stop' ? 'cancelled' : 'paused', '按用户要求停止本次运行。');
      return;
    }
    if (cmd?.action === 'status' || cmd?.action === 'help') return;
    const edit = cmd?.action === 'edit';
    const next = edit ? cmd.text : [this.goal.objective, cmd?.text ?? text.trim()].filter(Boolean).join('\n');
    if (!next || next.length > MAX_OBJECTIVE) {
      this.overflow = true;
      return;
    }
    this.goal.objective = next;
    this.evidence = new Evidence();
    this.lastProgress = 0;
    this.repeatedTools = 0;
    this.goal.suggestions = [];
    this.goal.phase = 'planning';
    this.goal.checks = [];
    this.goal.issues = [];
    this.goal.reason = '';
    this.rejected = '';
    this.audit = '';
    this.stalls = 0;
    record(this.goal, '用户补充要求，重新核对目标与验收项。');
    this.save();
  }
  async review(draft: string, signal: AbortSignal, truncated = false) {
    const g = this.goal;
    const again = { action: 'continue' } as const;
    const replace = (reply: string) => ({ action: 'replace' as const, reply });
    this.ensureActive(signal);
    if (this.pendingInput()) return again;
    g.rounds++;
    if (truncated || !draft) {
      const reason = truncated ? '输出达到上限，请精简并重新提交完整答复。' : '请提交非空的完整答复。';
      record(g, reason);
      if (this.remaining() <= 0) {
        this.end('paused', `达到验收次数上限。${reason}`);
        return replace(this.reply(describe(g), 'warning'));
      }
      g.reason = reason;
      g.phase = 'repairing';
      this.save();
      return again;
    }
    let verdict;
    try {
      if (this.evidence.needsAudit) {
        g.phase = 'reviewing';
        this.save();
        const audit = await this.ctx.subagents!.run({
          type: 'GoalReviewer',
          description: 'Goal 独立审查',
          caller: { owner: this.owner },
          signal,
          contextMode: 'none',
          images: this.evidence.images(),
          prompt: JSON.stringify({
            objective: g.objective,
            criteria: g.checks.map((c) => c.title),
            work: this.evidence.summary(),
            imageIds: this.evidence.imageIds(),
          }),
        });
        this.ensureActive(signal);
        if (audit.status !== 'completed' || !audit.output.trim()) throw new Error('独立审查未完成');
        this.audit = clip(audit.output, 3200);
        this.evidence.reviewed(this.audit);
      }
      if (this.pendingInput()) {
        g.rounds--;
        return again;
      }
      g.phase = 'verifying';
      this.save();
      verdict = await this.structured(
        'Goal 验收',
        EVALUATE,
        {
          objective: g.objective,
          criteria: g.checks.map(({ title, method, kind }, i) => ({ id: i + 1, title, method, kind })),
          observations: this.evidence.samples,
          audit: this.audit,
          unresolved: g.issues,
          draft,
        },
        signal,
        (text) => evaluate(text, g, this.evidence),
      );
    } catch {
      return replace(this.unavailable(signal));
    }
    this.ensureActive(signal);
    if (this.pendingInput()) {
      g.rounds--;
      return again;
    }
    const limited = this.limit();
    if (limited !== undefined) return replace(limited);
    const before = g.checks.filter((c) => c.status === 'verified').length;
    g.checks = verdict.checks;
    g.suggestions = verdict.suggestions;
    g.issues = verdict.issues;
    g.reason = verdict.summary;
    const passed = g.checks.filter((c) => c.status === 'verified').length;
    record(g, `第 ${g.rounds} 次验收 · ${passed}/${g.checks.length} · ${verdict.summary}`);
    if (verdict.passed) {
      this.end('achieved', verdict.summary);
      return { action: 'accept' } as const;
    }
    if (verdict.blocked) {
      this.end('blocked', verdict.summary);
      return replace(this.reply(describe(g), 'warning'));
    }
    const changed = this.evidence.distinct > this.lastProgress || passed > before;
    this.stalls = changed ? 0 : this.stalls + 1;
    this.lastProgress = this.evidence.distinct;
    if (this.remaining() <= 0 || this.stalls >= 2) {
      this.end('paused', `${this.stalls >= 2 ? '连续验收没有新进展' : '达到验收次数上限'}。${verdict.summary}`);
      return replace(this.reply(describe(g), 'warning'));
    }
    g.phase = 'repairing';
    this.rejected = clip(draft, 4800);
    if (this.stalls) g.reason = `请换一种方法调查，避免重复无效操作。${g.reason}`;
    this.save();
    return again;
  }
}
