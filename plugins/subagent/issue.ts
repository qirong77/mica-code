import { clip } from './views.js';

export type SubagentIssueInput = {
  parentId: string | null;
  parentTitle?: string;
  task: string;
};

/**
 * 把一次派发变成子会话的第一条用户消息；后续 send 不重复包装。
 *
 * 整封信封都是标签：`<task>`（父会话按 `<goal>` / `<boundary>` / `<clues>` / `<acceptance>`
 * 写）、`<context>`、`<instructions>`；回执同样是四个标签（`<conclusion>` / `<changes>` /
 * `<verification>` / `<remaining>`），`renderCollect` 的收尾视图按字段渲染。
 * 任务正文放在最前面：会话标题缺省按第一条消息派生，rename 之前至少从 `<task>` 开始。
 */
export function buildSubagentIssuePrompt(input: SubagentIssueInput): string {
  const task = input.task.trim();
  const parentTitle = clip(input.parentTitle?.trim() || '未命名会话', 120);
  const parentId = input.parentId?.trim();
  return [
    '<task>',
    task,
    '</task>',
    '',
    '<context>',
    `<parent-title>${parentTitle}</parent-title>`,
    ...(parentId ? [`<parent-id>${parentId}</parent-id>`] : []),
    '</context>',
    '',
    '<instructions>',
    '这是父会话派发给你的一个 issue。请围绕 <task> 执行；信息不足或被阻塞时不要猜，把缺什么写进 <remaining>。',
    '完成后最后一条消息用下面四个标签收尾（父会话按它们取回执）：',
    '<conclusion>…</conclusion>',
    '<changes>…</changes>',
    '<verification>…</verification>',
    '<remaining>…（没有就写「无」）</remaining>',
    '</instructions>',
  ].join('\n');
}
