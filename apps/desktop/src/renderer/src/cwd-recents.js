/**
 * 「最近路径」的收集、筛选与排序（纯逻辑，便于单测）。
 *
 * 清单只有一个来源：用户自己切过的目录。谁切过去就记一条，写在运行时共享的界面状态
 * （`ui-state` 的 `recentCwds`）里，最多留 10 条——**不按会话记录统计**：同一个目录
 * 开过几百条会话，与「我最近在哪里干活」是两件事。面板里的搜索只在这份清单上过滤 + 重排，
 * 不查文件系统：用户要找的是自己用过的目录，去扫盘既慢又会把无关目录塞进来。
 */

/** 最近路径最多保留多少条（也是面板里显示的上限）。 */
export const MAX_RECENT_CWDS = 10

/** 目录路径归一：去掉首尾空白与末尾斜杠（根目录除外），同一个目录不要出现两条。 */
export function normalizeCwd(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

/** 界面状态里的值 → 规整后的路径数组：只认字符串，去空、去重、截断。 */
export function sanitizeRecentCwds(value, { limit = MAX_RECENT_CWDS } = {}) {
  const list = Array.isArray(value) ? value : []
  const capped = Math.max(0, limit)
  const seen = new Set()
  const paths = []
  for (const item of list) {
    const path = normalizeCwd(item)
    if (!path || seen.has(path)) continue
    seen.add(path)
    paths.push(path)
    if (paths.length >= capped) break
  }
  return paths
}

/** 把一个刚切过去的路径提到最前面，返回新的最近路径数组。 */
export function withRecentCwd(value, path, { limit = MAX_RECENT_CWDS } = {}) {
  const next = normalizeCwd(path)
  const current = Array.isArray(value) ? value : []
  if (!next) return sanitizeRecentCwds(current, { limit })
  return sanitizeRecentCwds([next, ...current], { limit })
}

/** 最近路径 → 选择器条目；数组顺序就是「最近用过」的顺序。 */
export function recentCwdEntries(value, { limit = MAX_RECENT_CWDS } = {}) {
  return sanitizeRecentCwds(value, { limit }).map((path) => ({ path }))
}

/** 查询串 → 小写词元。多段查询（`mica desktop`）按「每段都要命中路径」理解。 */
export function cwdQueryTokens(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
}

export function matchesCwdQuery(path, tokens) {
  if (!tokens || tokens.length === 0) return true
  const haystack = String(path ?? '').toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

/** 路径末段（项目名）。末段总在行尾完整显示，路径过长时只截断前面那截。 */
export function splitCwd(path) {
  const value = String(path ?? '')
  const index = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
  if (index < 0) return { head: '', tail: value }
  return { head: value.slice(0, index + 1), tail: value.slice(index + 1) }
}

/** 末段命中档位：数字越小越靠前。项目名整体命中比只在路径别处命中更可能是想要的。 */
export function cwdMatchRank(path, token) {
  const tail = splitCwd(path).tail.toLowerCase()
  if (tail === token) return 0
  if (tail.startsWith(token)) return 1
  if (tail.includes(token)) return 2
  return 3
}

/**
 * 过滤 + 重排。查询为空时保持「最近使用」的原顺序；有查询时先按末段命中档位，再按路径短的
 * 优先，然后才回到原有次序——同名项目在浅目录里的那个通常才是用户要的。
 */
export function rankCwdMatches(entries, query, { limit = MAX_RECENT_CWDS } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const capped = Math.max(0, limit)
  const tokens = cwdQueryTokens(query)
  if (tokens.length === 0) return list.slice(0, capped)
  const scored = []
  for (const [index, entry] of list.entries()) {
    const path = String(entry?.path ?? '')
    if (!matchesCwdQuery(path, tokens)) continue
    // 取所有词里最好的一档：多词查询（`mica desktop`）里只要有一词命中项目名，
    // 就说明这个词指的就是这个目录，不该被另一个只在路径中段命中的词压下去。
    let rank = 3
    for (const token of tokens) rank = Math.min(rank, cwdMatchRank(path, token))
    scored.push({ entry, rank, index })
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.entry.path.length - b.entry.path.length ||
      a.index - b.index ||
      a.entry.path.localeCompare(b.entry.path)
  )
  return scored.slice(0, capped).map((item) => item.entry)
}
