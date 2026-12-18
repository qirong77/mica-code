import type { ThreadBinding } from './state.js';

/** 排在大多数插件段落之后：Thread 是本次运行的上下文，追加在末尾（保持前面的前缀稳定）。 */
export const THREAD_PROMPT_ORDER = 95;

/**
 * Thread 模式的提示词段：本次运行开始时捕获的 thread.md 快照 + 一条操作约定。
 *
 * 只在会话绑定了 Thread 时返回非空；没绑定就是空串（不占上下文）。
 */
export function renderThreadPrompt(binding: ThreadBinding | undefined): string {
  if (!binding) return '';
  return [
    `# Thread · ${binding.name}`,
    '',
    '你正在一个 Thread 运行中。下面是这个 thread 的 thread.md 快照（最新内容可用 `thread_read` 读取）：',
    '',
    '<thread-md>',
    binding.snapshot,
    '</thread-md>',
    '',
    '## 操作约定',
    '- 动手前按上面的「目标」「运行路径」「约束与验证」执行；不要改动「目标」，除非用户明确要求。',
    '- 需要更细的子文档或过去的记录时，用 `thread_read` 读取（不传 path 读 thread.md，传 `records/` 列记录）。',
    '- 本轮结束前调用 `thread_record_write` 写一条记录：`summary`（一句话概括）、`done`（做了什么）、`evidence`（结果与依据，能列数字就列数字）、`leftovers`（遗留与没确认的部分）、`artifacts`（可选，产物路径）。宿主会写进 records/ 并刷新 thread.md 的「最近记录」。',
    '- 只写有证据的结论；没做完或没验证的事写进 `leftovers`。',
  ].join('\n');
}
