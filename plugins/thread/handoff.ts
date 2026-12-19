import { clip, MAX_SUMMARY_CHARS, oneLine, RECENT_RECORDS_KEPT, sectionBody, type Thread } from './store.js';

const AUTO = '自动记录：';

/** 只摘录已有文字。跳过 Markdown 格式行和代码块，保留数字、单位与行内代码的内容。 */
function excerpt(text: string, limit: number): string {
  const lines = text.replace(/```[\s\S]*?(?:```|$)/g, '').split(/\r?\n/);
  const words = lines.map((line) => line.trim())
    .filter((line) => line && !/^(?:#{1,6}\s|\|[\s:|-]+$|---+$)/.test(line))
    .map((line) => line.replace(/^(?:[-*+]\s+|\d+[.)]\s+|>\s*)/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, ''));
  return clip(oneLine(words.join(' ')), limit);
}

export function automaticSummary(reply: string, outcome: string): string {
  const status = outcome === 'completed' ? '' : outcome === 'aborted' ? '本轮中断。' : '本轮出错。';
  const result = excerpt(reply, MAX_SUMMARY_CHARS) || '未取得本轮答复，进展待核实。';
  return clip(`${AUTO}${status}${result}`, MAX_SUMMARY_CHARS);
}

/** 与索引同一次读取，最多查最近五条。手工维护的「遗留事项」始终独立于上次运行。 */
export function recentHandoff(thread: Thread) {
  let evidence = '';
  let leftovers = '';
  const entries = thread.recent.slice(0, RECENT_RECORDS_KEPT).map((entry, index) => {
    const auto = entry.summary.startsWith(AUTO);
    if (index > 0 && !auto) return entry;
    const record = thread.records.read(entry.file);
    if (!record) return entry;
    if (auto) {
      const reply = record.match(/本轮最后答复（节选）：\r?\n([\s\S]*?)(?:\r?\n\r?\n## 遗留\r?\n|$)/)?.[1];
      if (!reply) return entry;
      const done = sectionBody(record, '做了什么');
      const outcome = done.startsWith('本轮（被中断）') ? 'aborted' : done.startsWith('本轮（出错）') ? 'failed' : 'completed';
      return { ...entry, summary: automaticSummary(reply, outcome) };
    }
    evidence = excerpt(sectionBody(record, '结果与依据'), 240);
    const pending = sectionBody(record, '遗留');
    if (pending && !/^(?:无|暂无|无遗留(?:事项)?)[。.]?$/.test(pending)) leftovers = excerpt(pending, 240);
    return entry;
  });
  return { entries, evidence, leftovers };
}

/** 只在快照里增加最近一次的依据与遗留，手写正文和原始记录保留原样。 */
export function handoffSnapshot(thread: Thread): string {
  const { entries, evidence, leftovers } = recentHandoff(thread);
  if (!entries.length) return thread.threadMd;
  const index = sectionBody(thread.threadMd, '最近记录');
  const enhanced = index.split(/\r?\n/).map((line) => {
    const entry = entries.find((item) => line.includes(`](${item.file}) — `));
    return entry ? `${line.slice(0, line.indexOf(' — '))} — ${entry.summary}` : line;
  });
  if (evidence) enhanced.push(`上次依据（节选） ${evidence}`);
  if (leftovers) enhanced.push(`上次遗留（节选） ${leftovers}`);
  return thread.threadMd.replace(index, () => enhanced.join('\n'));
}

/** 只在打开详情或明确检索时列目录，按索引顺序优先，更早的按时间和数字后缀倒序。 */
export function orderedRecords(thread: Thread): string[] {
  const indexed = new Map(thread.recent.map((entry, index) => [entry.file, index]));
  return thread.records.list().sort((a, b) => {
    const rank = (indexed.get(a) ?? indexed.size) - (indexed.get(b) ?? indexed.size);
    return rank || b.localeCompare(a, 'en', { numeric: true });
  });
}

export function searchRecords(thread: Thread, query: string): string {
  const files = orderedRecords(thread).slice(0, 100);
  const needle = query.toLowerCase();
  const matches: string[] = [];
  for (const file of files) {
    const summary = thread.recent.find((item) => item.file === file)?.summary ?? '';
    const text = oneLine(`${summary} ${thread.records.read(file) ?? ''}`);
    const pos = text.toLowerCase().indexOf(needle);
    if (pos < 0) continue;
    const start = Math.max(0, pos - 60);
    matches.push(`${file} · ${start ? '…' : ''}${clip(text.slice(start), 200)}`);
    if (matches.length === 5) break;
  }
  return `检索范围为最近 ${files.length} 条，最多展示 5 条匹配记录。\n${matches.join('\n') || '未找到匹配记录。'}`;
}
