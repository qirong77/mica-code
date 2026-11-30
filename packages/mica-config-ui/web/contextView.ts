import type {
  ConfigWebContextAnalysis,
  ConfigWebContextItem,
  ConfigWebContextKind,
  ConfigWebContextToolSchema,
} from '../src/shared/types.js';

/**
 * 上下文占用的展示换算：分段、占比、排序、提示文案。
 *
 * 数据来自 `readSessionContextAnalysis`（server 侧的 `contextBreakdown`），这里只做纯展示，
 * 与 host / 运行时无关——桌面端的会话详情与浏览器里的配置页共用同一份实现。
 */

/** Dispatched after the host has checkpointed a changed session context. */
export const SESSION_CONTEXT_UPDATED_EVENT = 'mica:session-context-updated';

/** 界面上固定按这个顺序分组，避免类别顺序随体积跳动。 */
export const CONTEXT_KIND_ORDER: ConfigWebContextKind[] = [
  'user',
  'assistant',
  'reasoning',
  'tool_call',
  'tool_result',
  'image',
  'envelope',
  'other',
];

export const CONTEXT_KIND_LABELS: Record<ConfigWebContextKind, string> = {
  user: '用户消息',
  assistant: '助手回复',
  reasoning: '思考（reasoning）',
  tool_call: '工具调用',
  tool_result: '工具结果',
  image: '图片',
  envelope: '消息结构',
  other: '其它',
};

export function formatTokens(value: number): string {
  const n = Number(value) || 0;
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function sharePct(tokens: number, total: number): number {
  const sum = Number(total) || 0;
  if (sum <= 0) return 0;
  return Math.round(((Number(tokens) || 0) / sum) * 1000) / 10;
}

/** 占比文字：极小但非零的值不显示成 0%，否则看起来像没占。 */
export function formatShare(tokens: number, total: number): string {
  if (!(total > 0)) return '—';
  if (!tokens) return '0%';
  const pct = sharePct(tokens, total);
  if (pct === 0) return tokens < 0 ? '>−0.1%' : '<0.1%';
  return `${pct}%`;
}

export function contextTotalTokens(analysis: ConfigWebContextAnalysis | null | undefined): number {
  return analysis?.currentContextUsage?.totalTokens ?? analysis?.messageTokens ?? 0;
}

export type ContextSegment = {
  key: string;
  label: string;
  tokens: number;
  count: number | null;
  kind: ConfigWebContextKind | 'systemPrompt' | 'toolSchemas' | 'overhead';
};

export type ContextToolSchemaServer = {
  name: string;
  tokens: number;
  tools: ConfigWebContextToolSchema[];
};

export type ContextToolSchemaSummary = {
  totalTokens: number;
  otherTokens: number;
  mcpTokens: number;
  otherTools: ConfigWebContextToolSchema[];
  mcpServers: ContextToolSchemaServer[];
};

/**
 * 工具定义的独立投影：MCP server / tool 只是 MCP 总量的下钻，不会在总数之外再累加。
 * 返回 null 表示快照没有这份记录，不能用当前工具注册表补齐。
 */
export function contextToolSchemaSummary(
  analysis: ConfigWebContextAnalysis | null | undefined,
): ContextToolSchemaSummary | null {
  if (!analysis || !Array.isArray(analysis.toolSchemas)) return null;
  const otherTools: ConfigWebContextToolSchema[] = [];
  const serverMap = new Map<string, ConfigWebContextToolSchema[]>();
  let otherTokens = 0;
  let mcpTokens = 0;
  for (const tool of analysis.toolSchemas) {
    const tokens = Number(tool.tokens);
    if (!Number.isFinite(tokens) || tokens < 0) continue;
    if (tool.source === 'mcp') {
      mcpTokens += tokens;
      const server = tool.server?.trim() || '未记录 server';
      const tools = serverMap.get(server);
      if (tools) tools.push(tool);
      else serverMap.set(server, [tool]);
    } else {
      otherTokens += tokens;
      otherTools.push(tool);
    }
  }
  const sortTools = (left: ConfigWebContextToolSchema, right: ConfigWebContextToolSchema) =>
    right.tokens - left.tokens || left.name.localeCompare(right.name);
  otherTools.sort(sortTools);
  const mcpServers = [...serverMap.entries()]
    .map(([name, tools]) => ({
      name,
      tokens: tools.reduce((sum, tool) => sum + tool.tokens, 0),
      tools: tools.sort(sortTools),
    }))
    .sort((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name));
  return {
    totalTokens: otherTokens + mcpTokens,
    otherTokens,
    mcpTokens,
    otherTools,
    mcpServers,
  };
}

export function toolSchemaReferenceNote(analysis: ConfigWebContextAnalysis | null | undefined): string {
  if (!Array.isArray(analysis?.toolSchemas)) return '这份快照未记录请求携带的工具定义。';
  if (analysis.staleInput) return '工具定义按最近一次请求估算，之后会话发生过压缩或裁剪。';
  return '按最近一次请求携带的定义估算。MCP 工具明细已计入工具定义总量。';
}

export function contextBarSegments(analysis: ConfigWebContextAnalysis | null | undefined): ContextSegment[] {
  if (!analysis) return [];
  const categories = Array.isArray(analysis.categories) ? analysis.categories : [];
  const byKind = new Map(categories.map((row) => [row.kind, row]));
  const segments: ContextSegment[] = [];
  for (const kind of CONTEXT_KIND_ORDER) {
    const row = byKind.get(kind);
    if (!row || !row.tokens) continue;
    segments.push({ key: kind, label: CONTEXT_KIND_LABELS[kind], tokens: row.tokens, count: row.count, kind });
  }
  if (analysis.systemPromptTokens) {
    segments.push({
      key: 'systemPrompt',
      kind: 'systemPrompt',
      label: '系统提示词',
      tokens: analysis.systemPromptTokens,
      count: null,
    });
  }
  const schemaTokens = analysis.toolSchemas?.reduce((sum, tool) => sum + tool.tokens, 0) ?? 0;
  if (schemaTokens) {
    segments.push({ key: 'toolSchemas', kind: 'toolSchemas', label: '工具定义', tokens: schemaTokens, count: null });
  }
  if (analysis.overheadTokens) {
    segments.push({
      key: 'overhead',
      label: analysis.currentContextUsage?.estimated ? '总量与分类估算差额' : '实测与分类估算差额',
      tokens: analysis.overheadTokens,
      count: null,
      kind: 'overhead',
    });
  }
  return segments;
}

/** The hover card and session details show the same ordered sources and measure every bar against the same total. */
export function contextSourceRows(analysis: ConfigWebContextAnalysis, total = contextTotalTokens(analysis)) {
  return contextBarSegments(analysis)
    .sort((left, right) => right.tokens - left.tokens)
    .map((source) => ({
      ...source,
      tokensLabel: `~${formatTokens(source.tokens)}`,
      shareLabel: formatShare(source.tokens, total),
      sharePct: Math.min(100, Math.max(0, sharePct(source.tokens, total))),
    }));
}

function formatTimestamp(value?: string): string {
  const time = Date.parse(value ?? '');
  if (!Number.isFinite(time)) return '';
  const date = new Date(time);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 最近一次请求的 input 被 compact / 裁剪作废时的说明（没有这种情况就返回空串）。 */
export function staleReferenceNote(analysis: ConfigWebContextAnalysis | null | undefined): string {
  const stale = analysis?.staleInput;
  const inputTokens = Number(stale?.inputTokens) || 0;
  if (inputTokens <= 0) return '';
  if (stale?.reason === 'truncated') {
    return `这份快照的历史在最近一次请求之后被裁剪过（请求时 ${stale.recordedMessages} 条消息，现在 ${stale.currentMessages} 条）：那次请求的 input ${inputTokens.toLocaleString()} 含已被裁掉的内容，与当前快照不可比，不计入占比。`;
  }
  const at = formatTimestamp(stale?.compactedAt);
  const when = at ? `（${at}）` : '';
  return `这份快照在最近一次请求之后被压缩过${when}：那次请求的 input ${inputTokens.toLocaleString()} 含已被压缩清理的内容，与当前快照不可比，不计入占比。`;
}

export function filterContextItems(
  items: ConfigWebContextItem[],
  kind: ConfigWebContextKind | 'all',
): ConfigWebContextItem[] {
  const list = Array.isArray(items) ? items : [];
  if (!kind || kind === 'all') return list;
  return list.filter((item) => item.kind === kind);
}

/** `size` 用于「谁占了上下文」，`order` 用于顺着对话看。 */
export function sortContextItems(items: ConfigWebContextItem[], mode: 'size' | 'order'): ConfigWebContextItem[] {
  const list = [...(Array.isArray(items) ? items : [])];
  if (mode === 'order') return list;
  return list.sort((a, b) => b.tokens - a.tokens || a.sequence - b.sequence);
}

export function contextItemCounts(items: ConfigWebContextItem[]): Map<ConfigWebContextKind, number> {
  const counts = new Map<ConfigWebContextKind, number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return counts;
}

/** 单行摘要：折叠空白后截断，用来在列表里直接认出这条是什么。 */
export function contentPreview(text: string | undefined, max = 60): string {
  if (!text) return '';
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * 每行的主标题。行首徽章已经写明类别，所以标题给最能认出内容的东西：
 * 工具名 > 正文摘要 > 类别兜底。
 */
export function contextItemTitle(item: ConfigWebContextItem): string {
  if (item.name) return item.name;
  const preview = contentPreview(item.content);
  if (preview) return preview;
  return CONTEXT_KIND_LABELS[item.kind];
}

/** 每行的副标题：清理标记、媒体张数、调用 id。 */
export function contextItemSubtitle(item: ConfigWebContextItem): string {
  const bits: string[] = [];
  if (item.kind === 'tool_call' && item.content) bits.push(contentPreview(item.content, 48));
  if (item.cleared) bits.push('已清理为占位符');
  if ((item.imageCount ?? 0) > 0) bits.push(`含 ${item.imageCount} 张图片`);
  else if (item.hasImage) bits.push('含图片');
  if ((item.mediaCount ?? 0) > 0) bits.push(`含 ${item.mediaCount} 个文档/文件（未计入估算）`);
  if ((item.encryptedChars ?? 0) > 0) bits.push('含加密推理链');
  if (item.truncated && item.kind !== 'tool_call') bits.push('正文已截断');
  if (item.toolCallId) bits.push(item.toolCallId.slice(0, 16));
  return bits.join(' · ');
}

/** 类别在堆叠条 / 图例 / 类别表里的同一个颜色。 */
export function contextKindClass(kind: ConfigWebContextKind | 'overhead'): string {
  return `context-kind-${kind}`;
}
