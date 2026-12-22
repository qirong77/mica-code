import { registerBundledSkill, type PluginContext } from '@packages/mica-plugin/index.js';
import type {
  RuntimeSessionLaunchHookEvent,
  RuntimeTurnAfterHookEvent,
  RuntimeTurnBeforeHookEvent,
} from '@packages/mica-runtime/index.js';
import { automaticSummary } from './handoff.js';
import { createThreadPanel } from './panel.js';
import { renderThreadPrompt, THREAD_PROMPT_ORDER } from './prompt.js';
import { createThreadRepository } from './repository.js';
import {
  describeThreadList,
  makeBinding,
  parseThreadArgs,
  refreshBinding,
  restoreBinding,
  SNAPSHOT_REFRESH_MS,
} from './state.js';
import { clip, oneLine, sectionBody } from './store.js';
import { ThreadCreateTool, ThreadReadTool, ThreadRecordWriteTool } from './tools.js';
import SKILL_MD from './skill/SKILL.md' with { type: 'text' };

/** 从消息内容里取纯文本（字符串或内容块数组）。 */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
        return (block as { text: string }).text;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}


/**
 * Thread：可复用的任务上下文。
 *
 * - 存储：`$MICA_HOME/threads/<id>/`（thread.md + records/ + meta.json），只存文本；
 * - 绑定：会话的 `pluginState.thread` 保存 thread.md 快照；thread.md 闲置超过 1 小时后
 *   每轮 `turn:before` 会用最新的 thread.md 替换它（1 小时内不动）；
 * - 读：绑定后把快照 + 操作约定注入提示词，工具 `thread_read` 按需读子文档与记录；
 * - 写：`thread_record_write` 写一条 record 并刷新 thread.md 的「最近记录」；
 *   模型未写时 `turn:after` 自动补记一条；
 * - 界面：输入框下方的标签开关侧栏，可查看交接信息、记录和任务资料；还没跑过一轮时
 *   标签右上角还有一枚 ×（`tag.clear`）可以取消绑定，跑过之后固定、只剩开关侧栏；
 * - 入口：桌面从输入框左下角「+」菜单 → Thread（二级菜单/侧栏）选择，选后本会话固定；
 *   CLI 用 `/thread <名字> [要求]` 命令启动，`/thread` 看状态、`/thread list` 列出全部。
 */
export default function setup(ctx: PluginContext): void {
  // `paths.config` 是 MICA_HOME（`paths.home` 是系统 HOME）；threads 目录挂在 MICA_HOME 下。
  const home = ctx.paths?.config?.trim();
  if (!home) throw new Error('Thread 需要可用的 MICA_HOME 路径。');
  const state = ctx.sessionState;
  if (!state) throw new Error('Thread 需要宿主提供 sessionState 能力。');
  const tools = ctx.tools;
  if (!tools) throw new Error('Thread 需要宿主提供 tools 能力。');
  // 云模式（配置了 Session Service）走服务端 /v1/threads 文档；本地模式读写 $MICA_HOME/threads。
  const repo = createThreadRepository(home);

  const keep = (disposable: { dispose(): void }) => ctx.onDispose(() => disposable.dispose());
  const ownerOf = (context?: unknown): object | undefined => {
    const owner = ctx.session?.captureOwner?.(context);
    return owner && typeof owner === 'object' ? owner : undefined;
  };
  const bindingAt = (owner?: unknown) => restoreBinding(state.get(owner));
  /** 本轮已经写过 record（模型调用过 thread_record_write），`turn:after` 不再兜底。 */
  const recorded = new WeakSet<object>();

  // 会话一旦绑定 Thread 就固定下来：本会话内不能换成别的，也不能退出（要换就新开会话）。
  const bind = async (
    threadId: string,
    owner?: unknown,
  ): Promise<{ ok: true; name: string } | { ok: false; message: string }> => {
    const existing = bindingAt(owner);
    if (existing) {
      if (existing.threadId !== threadId) {
        return { ok: false, message: `当前会话的 Thread 已固定为「${existing.name}」，本会话内不能更换。` };
      }
      return { ok: true, name: existing.name };
    }
    let thread;
    try {
      thread = await repo.load(threadId);
    } catch (error) {
      return { ok: false, message: `读取 Thread 失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (!thread) return { ok: false, message: `找不到 Thread：${threadId}。用 /thread list 查看可选项。` };
    state.set(makeBinding(thread), owner);
    return { ok: true, name: thread.name };
  };

  /**
   * 这次绑定能不能取消：本会话还没有跑过一轮（没有已提交的用户/助手消息）时，绑定只是
   * 在桌面端「+」菜单里选了一下，提示词还没带过快照、也没有记录写下，可以反悔；跑过
   * 一轮之后绑定即生效，不能退出或更换。拿不到会话消息时按「已生效」从严（返回 false），
   * 免得宿主没给全能力时把已生效的绑定误退掉。
   */
  const canClearBinding = (owner?: unknown): boolean => {
    const messages = ctx.session?.messages(owner);
    if (!Array.isArray(messages)) return false;
    return !messages.some((message) => message.role === 'user' || message.role === 'assistant');
  };

  /** 取消绑定并清掉会话状态；已经跑过一轮时拒绝，绑定不变。 */
  const unbind = (owner?: unknown): { ok: true; name: string } | { ok: false; message: string } => {
    const binding = bindingAt(owner);
    if (!binding) return { ok: false, message: '当前会话没有绑定 Thread，不需要退出。' };
    if (!canClearBinding(owner)) {
      return { ok: false, message: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能退出或更换。` };
    }
    state.clear(owner);
    return { ok: true, name: binding.name };
  };

  type ParsedOutcome = { reply: string } | { bound: { name: string; threadId: string; request: string } };
  /** `/thread` 参数的统一处理：要么直接回一句，要么已绑定（可能还带着本轮要求）。 */
  const applyArgs = async (args: string, owner: object | undefined): Promise<ParsedOutcome> => {
    const trimmed = String(args ?? '').trim();
    let threads;
    try {
      threads = await repo.list();
    } catch (error) {
      return { reply: `读取 Thread 列表失败：${error instanceof Error ? error.message : String(error)}` };
    }
    const parsed = parseThreadArgs(trimmed, threads);
    if (parsed.action === 'status') {
      const binding = bindingAt(owner);
      if (!binding) return { reply: '当前会话未绑定 Thread。使用 /thread <名称> [要求]，或在输入框「+」菜单的 Thread 列表中选择。' };
      let thread;
      try {
        thread = await repo.load(binding.threadId);
      } catch {
        thread = undefined;
      }
      const task = thread ? clip(oneLine(sectionBody(thread.threadMd, '目标')), 160) : '（thread 文件已不存在）';
      return { reply: `Thread · ${binding.name}\n${task}` };
    }
    if (parsed.action === 'list') return { reply: describeThreadList(threads, bindingAt(owner)?.threadId) };
    if (parsed.action === 'off') {
      const result = unbind(owner);
      if (!result.ok) return { reply: result.message };
      return { reply: `已取消绑定 Thread「${result.name}」。` };
    }
    if (parsed.action === 'unknown') {
      const names = threads.map((thread) => thread.name).join('、');
      return {
        reply: `找不到 Thread：${clip(parsed.text, 40)}。${names ? `可选项：${names}` : '暂无 Thread。'}`,
      };
    }
    const existing = bindingAt(owner);
    if (existing) {
      if (existing.threadId !== parsed.threadId) {
        return { reply: `当前会话的 Thread 已固定为「${existing.name}」，本会话内不能更换。` };
      }
      if (!parsed.request) return { reply: `当前会话的 Thread 已固定为「${existing.name}」。` };
      return { bound: { name: existing.name, threadId: existing.threadId, request: parsed.request } };
    }
    const bound = await bind(parsed.threadId, owner);
    if (!bound.ok) return { reply: bound.message };
    return { bound: { name: bound.name, threadId: parsed.threadId, request: parsed.request } };
  };

  // 0) 启动参数（`mica exec/app-server --thread <名字或 id>`）：由这个插件认领并绑定。
  //    名字先按 id / 显示名精确匹配，避免 `parseThreadArgs` 把名字里的空格当成「本轮要求」。
  keep(
    ctx.hooks.on<RuntimeSessionLaunchHookEvent>(
      'session:launch',
      async (event) => {
        const spec = String(event.thread ?? '').trim();
        if (!spec) return;
        let threads;
        try {
          threads = await repo.list();
        } catch (error) {
          throw new Error(
            `读取 Thread 列表失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const idMatch = threads.find((thread) => thread.id === spec);
        const nameMatches = threads.filter((thread) => thread.name === spec);
        const target = idMatch ?? (nameMatches.length === 1 ? nameMatches[0] : undefined);
        if (!target) {
          if (nameMatches.length > 1) {
            throw new Error(`有多个同名 Thread「${spec}」，请改用 thread id 指定。`);
          }
          throw new Error(`找不到 Thread：${spec}`);
        }
        const existing = bindingAt(event.owner);
        if (existing) {
          if (existing.threadId === target.id) return { action: 'handled' as const };
          throw new Error(`当前会话的 Thread 已固定为「${existing.name}」，本会话内不能更换。`);
        }
        const bound = await bind(target.id, event.owner);
        if (!bound.ok) throw new Error(bound.message);
        return { action: 'handled' as const };
      },
      { pluginId: ctx.pluginId, failPolicy: 'stop' },
    ),
  );

  // 1) 提示词段：绑定后注入 thread.md 快照与操作约定；未绑定为空串。
  ctx.prompt?.section({
    id: 'thread',
    label: 'Thread',
    order: THREAD_PROMPT_ORDER,
    render: () => renderThreadPrompt(restoreBinding(state.get())),
  });

  // 2) 读写记录仅在绑定后可用。创建工具需要先加载 skill，且只在未绑定的会话里可用。
  const toolDeps = {
    repo,
    currentBinding: (owner: unknown) => bindingAt(owner),
    captureOwner: (context: unknown) => ownerOf(context),
    markRecorded: (owner: unknown) => {
      if (owner && typeof owner === 'object') recorded.add(owner);
    },
    sessionIdOf: (owner: unknown) => ctx.session?.describe(owner)?.id,
  };
  const threadToolsAvailable = (owner?: unknown) => Boolean(bindingAt(owner));
  keep(tools.register(new ThreadReadTool(toolDeps), { icon: '📖', available: threadToolsAvailable }));
  keep(tools.register(new ThreadRecordWriteTool(toolDeps), { icon: '📝', available: threadToolsAvailable }));
  const { skill, registration } = registerBundledSkill(ctx, { dirName: 'create-thread', markdown: SKILL_MD });
  if (!registration.skipped.length) {
    keep(
      tools.register(new ThreadCreateTool(toolDeps, bind), {
        icon: '🧵',
        skill: skill.name,
        primaryAgentOnly: true,
        available: (owner) => !bindingAt(owner),
      }),
    );
  }

  // 3) 命令（TUI 的 /thread 走这里）：/thread [名字 [本轮要求]] / list / off。
  keep(
    ctx.commands.register({
      name: 'thread',
      description: '绑定 Thread（本会话固定）：/thread <名称> [本轮要求]；/thread 查看当前，/thread list 列出全部',
      scope: 'local-only',
      allowDuringTurn: true,
      pluginId: ctx.pluginId,
      completionItems: [{ arg: 'list', description: '列出全部 Thread' }],
      async handler(_command, args) {
        const owner = ownerOf();
        const trimmed = String(args ?? '').trim();
        const say = (message: string) => {
          ctx.ui?.showMessage(message, 12000);
          return { ok: true as const };
        };
        const outcome = await applyArgs(trimmed, owner);
        if ('reply' in outcome) return say(outcome.reply);
        if (!outcome.bound.request) {
          return say(`已进入 Thread：${outcome.bound.name}。下一轮起会带上 thread.md，直接输入本轮要求即可。`);
        }
        const submitted = await ctx.runtime!.submit(outcome.bound.request, {
          source: 'command',
          displayText: `/thread ${trimmed}`,
          ifIdle: true,
          shouldSubmit: () => ownerOf() === owner,
        });
        if (!submitted.ok) {
          return say(
            submitted.reason === 'changed'
              ? '会话已更新，本轮要求未发送，请重新发送。'
              : `会话正忙，已绑定 Thread「${outcome.bound.name}」，但本轮要求未发送，请稍后重新发送。`,
          );
        }
        return { ok: true };
      },
    }),
  );

  // 4) 快照保鲜：thread.md 最近更新（meta.updatedAt）距今不到 1 小时就不动快照（前缀稳定）；
  //    超过 1 小时（这个 thread 已经闲置）才用最新的 thread.md 替换，下一轮提示词直接带上新内容。
  keep(
    ctx.hooks.on<RuntimeTurnBeforeHookEvent>(
      'turn:before',
      async (event) => {
        try {
          const owner = event.owner;
          const binding = bindingAt(owner);
          if (!binding) return;
          // 最近 1 小时内更新过的 Thread 本来就不会换快照（见 SNAPSHOT_REFRESH_MS 的规则）：
          // binding 里记着上次看到的 meta.updatedAt 时，直接跳过这一轮读云端文档的往返。
          const knownUpdatedAt = Date.parse(binding.threadUpdatedAt ?? '');
          if (Number.isFinite(knownUpdatedAt) && Date.now() - knownUpdatedAt < SNAPSHOT_REFRESH_MS) return;
          let thread;
          try {
            thread = await repo.load(binding.threadId);
          } catch {
            return;
          }
          if (!thread) return;
          const updatedAt = Date.parse(thread.meta.updatedAt);
          if (!Number.isFinite(updatedAt) || Date.now() - updatedAt < SNAPSHOT_REFRESH_MS) {
            // 刚被别处更新过：记下新的 updatedAt，接下来这一小时内的轮次都不必再读。
            if (thread.meta.updatedAt !== binding.threadUpdatedAt) {
              state.set({ ...binding, threadUpdatedAt: thread.meta.updatedAt }, owner);
            }
            return;
          }
          const next = refreshBinding(binding, thread);
          if (next.snapshot === binding.snapshot && next.name === binding.name) {
            if (next.threadUpdatedAt !== binding.threadUpdatedAt) {
              state.set({ ...binding, threadUpdatedAt: next.threadUpdatedAt }, owner);
            }
            return;
          }
          state.set(next, owner);
        } catch (error) {
          ctx.logger?.warn('thread-snapshot-refresh', {
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { pluginId: ctx.pluginId, priority: -100 },
    ),
  );

  // 5) 收尾兜底：本轮模型没调用 thread_record_write 时，自动写一条最小记录。
  keep(
    ctx.hooks.on<RuntimeTurnAfterHookEvent>(
      'turn:after',
      async (event) => {
        try {
          const owner = event.owner;
          if (owner && typeof owner === 'object' && recorded.delete(owner)) return;
          const binding = bindingAt(owner);
          if (!binding) return;
          const userText = oneLine(event.input.text || event.input.displayText || '');
          const sessionId = ctx.session?.describe(owner)?.id;
          const messages = ctx.session?.messages(owner) ?? [];
          // 中断时可能还没有答复，不能把上一轮的结论补记到本轮。
          const last = messages.findLast((message) => message.role !== 'notice');
          const reply = last?.role === 'assistant' ? messageText(last.content).trim() : '';
          const outcomeLabel =
            event.outcome === 'completed' ? '正常完成' : event.outcome === 'aborted' ? '被中断' : '出错';
          const summary = automaticSummary(reply, event.outcome);
          try {
            await repo.appendRecord(
              binding.threadId,
              {
                summary,
                done: [
                  `本轮（${outcomeLabel}）模型未调用 thread_record_write，以下由宿主自动记录。`,
                  '',
                  `用户输入：${clip(userText, 600) || '（无）'}`,
                ].join('\n'),
                evidence: reply ? `本轮最后答复（节选）：\n${clip(reply, 1500)}` : '',
                leftovers: '自动记录未总结；下一次运行可补充或更正。',
              },
              { sessionId },
            );
          } catch (error) {
            // 先写再判缺失：Thread 真的不在了（读得到但为 undefined）就静默跳过，别为
            // 「确认它还在」在成功路径上多花一次云端往返；读失败时保留原错误照常上报。
            const exists = await repo.load(binding.threadId).catch(() => true);
            if (!exists) return;
            throw error;
          }
          // 记录刚写完，thread.md 的 updatedAt 就是现在：记进 binding，下一轮 turn:before
          // 不用为了确认「是否还新鲜」再读一次云端文档。
          const latest = bindingAt(owner);
          if (latest?.threadId === binding.threadId) {
            state.set({ ...latest, threadUpdatedAt: new Date().toISOString() }, owner);
          }
        } catch (error) {
          ctx.logger?.warn('thread-fallback-record', {
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { pluginId: ctx.pluginId, priority: -100 },
    ),
  );

  // 6) 面板由桌面宿主提供，命令行会话仍可通过 skill 创建并用 /thread 选择。
  if (!ctx.desktop?.panel) return;
  const panelHandler = createThreadPanel({
    repo,
    currentBinding: () => bindingAt(),
    bind: (threadId) => bind(threadId),
    canClearBinding: () => canClearBinding(),
    unbind: () => unbind(),
  });
  keep(ctx.desktop.panel(panelHandler));
}
