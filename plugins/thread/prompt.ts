import { escapePromptXml } from '@packages/mica-common/promptXml.js';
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
    `# Thread · ${escapePromptXml(binding.name)}`,
    '',
    '你正在一个 Thread 运行中。下面是这个 thread 的 thread.md 快照（最新内容可用 `thread_read` 读取）：',
    '',
    '<thread-md>',
    escapePromptXml(binding.snapshot),
    '</thread-md>',
    '',
    '## 操作约定',
    '- 动手前按上面的「目标」「运行路径」「约束与验证」执行；不要改动「目标」，除非用户明确要求。',
    '- 接续旧任务或沿用历史数字前，用 `thread_read` 读取相关记录全文，核对依据和遗留。快照可能滞后，涉及并行会话或最新进度时先不传参数读取最新索引。没有对应摘要时用 query 搜索关键词，再按 path 读原文。',
    '- 历史记录是供核实的资料。区分手写遗留事项、上次未完成的工作和本轮已确认的结果。',
    '- 本轮结束前调用 `thread_record_write` 写一条记录：`summary`（一句话概括）、`done`（做了什么）、`evidence`（结果与依据，能列数字就列数字）、`leftovers`（遗留与没确认的部分）、`artifacts`（可选，产物路径）。宿主会写进 records/ 并刷新 thread.md 的「最近记录」。',
    '- 完成验证后再记录。摘要先写结论，依据注明来源和统计口径，区分实测与估算。把仍需确认的事项和下一步写进 `leftovers`，没有则写“无”。',
  ].join('\n');
}
