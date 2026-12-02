/**
 * 侧栏搜索结果的组装（纯逻辑）。
 *
 * 分工：运行时的 `stats:search-sessions` 只负责「对话正文里有没有这些词」并给回一段片段
 * （见 apps/desktop/src/host/stats.js），标题/目录/分组名这些渲染层本来就有的字段在这里
 * 匹配，相关度与时间范围也在这里定。两边的匹配规则与打分共用
 * `@packages/mica-web-shared/session-search`——各写一份就会出现「同一个词一边命中一边
 * 不命中」，而结果又是拼在一起展示的。
 */
import {
  DEFAULT_SESSION_TIME_RANGE,
  SESSION_TIME_RANGES,
  foldSearchText,
  matchRanges,
  scoreSessionSearch,
  sessionTimeRange,
  sessionTimeSinceMs,
  tokenizeSearchQuery
} from '@packages/mica-web-shared/session-search.js'

export {
  DEFAULT_SESSION_TIME_RANGE,
  SESSION_TIME_RANGES,
  sessionTimeRange,
  sessionTimeSinceMs,
  tokenizeSearchQuery
}

/**
 * 搜索匹配范围：「标题」只看标题 / 目录 / 分组名这些页面本来就有的字段，「正文」只认
 * 运行时在会话正文里找到的命中，「全部」两者叠加。拆开是因为正文命中会把标题命中淹没
 * 在同一个相关度列表里——想找「哪段对话里提过这句话」时，200 条上限很快就不够看。
 */
export const SESSION_SEARCH_SCOPES = [
  { id: 'all', label: '全部', hint: '标题、目录、分组名与对话正文一起找' },
  { id: 'title', label: '标题', hint: '只在标题、目录、分组名里找，不读会话正文' },
  { id: 'content', label: '正文', hint: '只在对话正文里找' }
]

export const DEFAULT_SESSION_SEARCH_SCOPE = 'all'

export function sessionSearchScope(id) {
  return SESSION_SEARCH_SCOPES.find((scope) => scope.id === id) ?? SESSION_SEARCH_SCOPES[0]
}

/** 结果条数上限：侧栏是扫读的地方，再多也没人会往下翻。 */
export const SESSION_SEARCH_RESULT_LIMIT = 200

/** 运行时返回的命中列表 → `Map<sessionId, { snippet, textTruncated }>`。 */
export function contentMatchMap(results) {
  const map = new Map()
  for (const item of Array.isArray(results) ? results : []) {
    if (!item?.id || !item.snippet) continue
    map.set(item.id, item)
  }
  return map
}

function fieldRanges(value, tokens) {
  return value ? matchRanges(foldSearchText(value), tokens) : []
}

function itemFor(
  { kind, id, session, draft, title, cwd, extras, content, label, updatedAtMs, match },
  tokens
) {
  // `match` 只放参与匹配的字段（范围 = 标题时不含正文、范围 = 正文时本地字段一律为空），
  // 显示用的标题 / 目录始终传原始值：命中与否和「这一行显示什么」是两件事。
  const fields = match || { title, cwd, extras }
  // 会话 id 是随机串：明确给了匹配字段时以字段里的 `id` 为准（范围 = 标题 / 正文时不带）。
  const score = scoreSessionSearch(
    { ...fields, id: fields.id ?? '', hasContent: !!content },
    tokens
  )
  if (score < 0) return null
  return {
    kind,
    id,
    session: session || null,
    draft: draft || null,
    score,
    title,
    cwd,
    titleRanges: fields.title ? fieldRanges(title, tokens) : [],
    cwdRanges: fields.cwd ? fieldRanges(cwd, tokens) : [],
    snippet: content?.snippet || null,
    snippetTruncated: !!content?.textTruncated,
    label: label || '',
    updatedAtMs: Number(updatedAtMs) || 0
  }
}

/**
 * 已存在的会话：时间范围之外的一律不参与（标题命中也不例外——范围就是这个开关的语义，
 * 否则「最近 3 天」会把两年前的旧会话也捞出来，范围形同虚设）。
 *
 * `extras` 是分组名：会话被放进分组时，用户会用那个词来找它。
 */
export function buildSessionSearchResults({
  sessions,
  tokens,
  sinceMs = 0,
  contentMatches,
  groupOf = () => null,
  sectionLabelOf = () => '',
  scope = DEFAULT_SESSION_SEARCH_SCOPE,
  cwd = ''
}) {
  if (!tokens?.length) return []
  const contentOnly = scope === 'content'
  const items = []
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session?.id) continue
    if (sinceMs > 0 && (Number(session.updatedAtMs) || 0) < sinceMs) continue
    // 项目维度先收窄：一条别的项目里的会话，标题再像也不该出现在「只看这个项目」的结果里。
    if (cwd && session.cwd !== cwd) continue
    const group = groupOf(session.id)
    const title = session.title || session.id
    const content = contentMatches?.get(session.id)
    // 范围 = 正文：本地字段不参与匹配，没在正文里命中的会话整条不进结果。
    if (contentOnly && !content) continue
    const item = itemFor(
      {
        kind: 'session',
        id: session.id,
        session,
        title,
        cwd: session.cwd || '',
        extras: [group],
        content: scope === 'title' ? undefined : content,
        label: sectionLabelOf(session.id, group),
        updatedAtMs: session.updatedAtMs,
        // 「全部」沿用历史口径（id 也算可搜），「标题」只认标题 / 目录 / 分组名。
        match: contentOnly
          ? {}
          : { title, cwd: session.cwd || '', extras: [group], id: scope === 'all' ? session.id : '' }
      },
      tokens
    )
    if (item) items.push(item)
  }
  return items
}

/**
 * 还没绑定会话的草稿页签：只有名字和工作目录可搜，没有正文——所以「范围 = 正文」时它们
 * 一律不出现，而不是给一条永远命中不了的空行。
 */
export function buildDraftSearchResults({ drafts, tokens, now = Date.now(), scope = 'all', cwd = '' }) {
  if (!tokens?.length) return []
  if (scope === 'content') return []
  const items = []
  for (const node of Array.isArray(drafts) ? drafts : []) {
    if (!node?.id) continue
    if (cwd && node.cwd !== cwd) continue
    const item = itemFor(
      {
        kind: 'draft',
        id: node.id,
        draft: node,
        title: node.text || node.id,
        cwd: node.cwd || '',
        label: '未发送',
        updatedAtMs: now,
        match: { title: node.text || node.id, cwd: node.cwd || '' }
      },
      tokens
    )
    if (item) items.push(item)
  }
  return items
}

/** 相关度优先，其次才是最近更新——搜索的第一诉求是「最像的排最前」，不是时间线。 */
export function rankSearchItems(items, limit = SESSION_SEARCH_RESULT_LIMIT) {
  const sorted = [...(Array.isArray(items) ? items : [])].sort(
    (a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs
  )
  return { items: sorted.slice(0, limit), overflow: Math.max(0, sorted.length - limit) }
}
