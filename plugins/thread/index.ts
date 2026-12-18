import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { RuntimeTurnAfterHookEvent, RuntimeTurnBeforeHookEvent } from '@packages/mica-runtime/index.js';
import { createThreadPanel } from './panel.js';
import { renderThreadPrompt, THREAD_PROMPT_ORDER } from './prompt.js';
import { createThreadRepository } from './repository.js';
import { describeThreadList, makeBinding, parseThreadArgs, restoreBinding } from './state.js';
import { clip, oneLine, sectionBody } from './store.js';
import { ThreadReadTool, ThreadRecordWriteTool } from './tools.js';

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

const THREAD_COMMAND = /^\/thread(?:\s+([\s\S]*))?$/i;

/**
 * Thread：可复用的任务上下文。
 *
 * - 存储：`$MICA_HOME/threads/<id>/`（thread.md + records/ + meta.json），只存文本；
 * - 绑定：会话的 `pluginState.thread` 保存 thread.md 快照，一次运行内不变；
 * - 读：绑定后把快照 + 操作约定注入提示词，工具 `thread_read` 按需读子文档与记录；
 * - 写：`thread_record_write` 写一条 record 并刷新 thread.md 的「最近做了些什么」；
 *   模型没写时 `turn:after` 自动兜底记一条；
 * - 界面：输入框「+」菜单的 Thread 面板（选择 / 查看 / 编辑 / 退出）与输入框上方摘要卡；
 * - 入口：加号面板、`/thread <名字> [要求]`、`/thread off`、`/thread list`。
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
  /** 本轮是 `/thread` 的本地回复（没有调用模型），`turn:after` 不写记录。 */
  const localReplies = new WeakSet<object>();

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
      if (!binding) return { reply: '还没有选择 Thread。用 /thread <名字> [要求] 或输入框「+」菜单里的 Thread 选择。' };
      let thread;
      try {
        thread = await repo.load(binding.threadId);
      } catch {
        thread = undefined;
      }
      const task = thread ? clip(oneLine(sectionBody(thread.threadMd, '要干什么')), 160) : '（thread 文件已不存在）';
      return { reply: `Thread · ${binding.name}\n${task}` };
    }
    if (parsed.action === 'list') return { reply: describeThreadList(threads, bindingAt(owner)?.threadId) };
    if (parsed.action === 'off') {
      const binding = bindingAt(owner);
      if (!binding) return { reply: '当前会话没有绑定 Thread，不需要退出。' };
      return { reply: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能退出或更换。` };
    }
    if (parsed.action === 'unknown') {
      const names = threads.map((thread) => thread.name).join('、');
      return {
        reply: `找不到 Thread：${clip(parsed.text, 40)}。${names ? `可选项：${names}` : '还没有 Thread。'}`,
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

  // 1) 提示词段：绑定后注入 thread.md 快照与操作约定；未绑定为空串。
  ctx.prompt?.section({
    id: 'thread',
    label: 'Thread',
    order: THREAD_PROMPT_ORDER,
    render: () => renderThreadPrompt(restoreBinding(state.get())),
  });

  // 2) 工具：thread_read（只读）与 thread_record_write（写记录并更新索引）。
  const toolDeps = {
    repo,
    currentBinding: (owner: unknown) => bindingAt(owner),
    captureOwner: (context: unknown) => ownerOf(context),
    markRecorded: (owner: unknown) => {
      if (owner && typeof owner === 'object') recorded.add(owner);
    },
    sessionIdOf: (owner: unknown) => ctx.session?.describe(owner)?.id,
  };
  keep(tools.register(new ThreadReadTool(toolDeps), { icon: '📖' }));
  keep(tools.register(new ThreadRecordWriteTool(toolDeps), { icon: '📝' }));

  // 3) 命令（TUI 的 /thread 走这里）：/thread [名字 [本轮要求]] / list / off。
  keep(
    ctx.commands.register({
      name: 'thread',
      description: '选择 Thread 模式并记录本轮运行，或查看、退出',
      scope: 'local-only',
      allowDuringTurn: true,
      pluginId: ctx.pluginId,
      completionItems: [
        { arg: 'list', description: '列出全部 Thread' },
        { arg: 'off', description: '退出 Thread 模式' },
      ],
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

  // 4) 桌面等常驻宿主里输入 `/thread ...`：命令面板不在这些宿主里执行，所以在 turn:before
  //    接住：只改绑定 / 回一句的（status、list、off、只选名字）用 reply 本地结束，不调模型；
  //    带着本轮要求的继续正常跑这一轮，新绑定在这轮的提示词里生效。
  keep(
    ctx.hooks.on<RuntimeTurnBeforeHookEvent>(
      'turn:before',
      async (event) => {
        const { input, owner, control } = event;
        if (!owner || input.source !== 'ui') return;
        const raw = String(input.text ?? '').trim();
        const match = THREAD_COMMAND.exec(raw);
        if (!match) return;
        const outcome = await applyArgs(match[1] ?? '', owner);
        if ('reply' in outcome) {
          localReplies.add(owner);
          if (!control) throw new Error('当前宿主没有提供本轮控制。');
          control({ prepare: async () => ({ reply: outcome.reply }) });
          return;
        }
        if (outcome.bound.request) return;
        localReplies.add(owner);
        if (!control) throw new Error('当前宿主没有提供本轮控制。');
        const reply = `已进入 Thread：${outcome.bound.name}。下一轮起会带上 thread.md，直接输入本轮要求即可。`;
        control({ prepare: async () => ({ reply }) });
      },
      { pluginId: ctx.pluginId },
    ),
  );

  // 5) 收尾兜底：本轮模型没调用 thread_record_write 时，自动写一条最小记录。
  keep(
    ctx.hooks.on<RuntimeTurnAfterHookEvent>(
      'turn:after',
      async (event) => {
        try {
          const owner = event.owner;
          if (owner && typeof owner === 'object') {
            const skip = localReplies.delete(owner) || recorded.delete(owner);
            if (skip) return;
          }
          const binding = bindingAt(owner);
          if (!binding) return;
          if (!(await repo.load(binding.threadId))) return;
          const userText = oneLine(event.input.text || event.input.displayText || '');
          const sessionId = ctx.session?.describe(owner)?.id;
          const messages = ctx.session?.messages(owner) ?? [];
          const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
          const reply = messageText(lastAssistant?.content).trim();
          const outcomeLabel =
            event.outcome === 'completed' ? '正常完成' : event.outcome === 'aborted' ? '被中断' : '出错';
          const summary = clip(`自动兜底：${userText || '本轮未总结'}`, 200);
          await repo.appendRecord(
            binding.threadId,
            {
              summary,
              done: [
                `本轮（${outcomeLabel}）模型没有调用 thread_record_write，以下由宿主自动兜底记录。`,
                '',
                `用户输入：${clip(userText, 600) || '（无）'}`,
              ].join('\n'),
              evidence: reply ? `本轮最后答复（节选）：\n${clip(reply, 1500)}` : '',
              leftovers: '自动兜底未总结；下一次运行可补充或更正。',
            },
            { sessionId },
          );
        } catch (error) {
          ctx.logger?.warn('thread-fallback-record', {
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
      { pluginId: ctx.pluginId, priority: -100 },
    ),
  );

  // 6) 桌面面板：输入框「+」菜单的 Thread 行打开它；绑定后输入框上方显示摘要卡。
  const panelHandler = createThreadPanel({
    repo,
    currentBinding: () => bindingAt(),
    bind: (threadId) => bind(threadId),
  });
  const panelRegistration = ctx.desktop?.panel?.(panelHandler);
  if (panelRegistration) keep(panelRegistration);
}
