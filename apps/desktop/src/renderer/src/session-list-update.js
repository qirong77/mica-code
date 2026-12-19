// 租约轮询和目录增量共用同一份展示结果，增量基线本身保持不变。
// `awaiting` 是云端活租约索引里的「正在等你选」集合（本地模式没有这一路，传 null）：
// 给了它就以它为准更新/撤掉 awaiting，没给就沿用行上已有的值、不主动清正在跑的行。
export function withSessionLeases(rows, live, awaiting = null) {
  if (!live) return rows
  let next = rows
  for (const [index, row] of rows.entries()) {
    const active = live.has(row.id)
    const waiting =
      awaiting && active
        ? awaiting.has(row.id)
        : active && !awaiting
          ? row.awaiting === true
          : false
    if (active === (row.remoteRunning === true) && waiting === (row.awaiting === true)) continue
    if (next === rows) next = rows.slice()
    const updated = { ...row }
    if (active) updated.remoteRunning = true
    else delete updated.remoteRunning
    if (waiting) updated.awaiting = true
    else delete updated.awaiting
    next[index] = updated
  }
  return next
}

/** 返回 null 表示增量基线失配，调用方应重读完整索引，不能把部分行当成全部列表。 */
export function applySessionListUpdate(previous, result, previousEtag) {
  if (result?.unchanged) return previous
  if (!Array.isArray(result?.sessions)) return null
  if (!result.delta) return result.sessions
  if (result.baseEtag !== previousEtag || !Array.isArray(result.removed)) return null
  if (Array.isArray(result.positions)) {
    const { positions, sessions, total, removed } = result
    if (positions.length !== sessions.length) return null
    const touched = new Set(removed)
    let last = -1
    for (const [i, index] of positions.entries()) {
      const id = sessions[i]?.id
      if (!id || touched.has(id) || !Number.isInteger(index) || index <= last || index >= total)
        return null
      last = index
      touched.add(id)
    }
    const kept = previous.filter((row) => !touched.has(row.id))
    if (kept.length + sessions.length !== total) return null
    let changed = 0
    return Array.from({ length: total }, (_, i) =>
      positions[changed] === i ? sessions[changed++] : kept[i - changed]
    )
  }
  if (!Array.isArray(result.order)) return null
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
