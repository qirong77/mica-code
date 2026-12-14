// 租约轮询和目录增量共用同一份展示结果，增量基线本身保持不变。
export function withSessionLeases(rows, live) {
  if (!live) return rows
  let next = rows
  for (const [index, row] of rows.entries()) {
    const active = live.has(row.id)
    if (active === (row.remoteRunning === true)) continue
    if (next === rows) next = rows.slice()
    const { remoteRunning: _running, awaiting: _awaiting, ...rest } = row
    next[index] = active ? { ...row, remoteRunning: true } : rest
  }
  return next
}

/** 返回 null 表示增量基线失配，调用方应重读完整索引，不能把部分行当成全部列表。 */
export function applySessionListUpdate(previous, result, previousEtag) {
  if (result?.unchanged) return previous
  if (!Array.isArray(result?.sessions)) return null
  if (!result.delta) return result.sessions
  if (
    result.baseEtag !== previousEtag ||
    !Array.isArray(result.order) ||
    !Array.isArray(result.removed)
  )
    return null
  const rows = new Map(previous.map((row) => [row.id, row]))
  for (const id of result.removed) rows.delete(id)
  for (const row of result.sessions) {
    if (!row?.id) return null
    rows.set(row.id, row)
  }
  if (rows.size !== result.order.length || new Set(result.order).size !== result.order.length)
    return null
  const ordered = result.order.map((id) => rows.get(id))
  return ordered.every(Boolean) ? ordered : null
}
