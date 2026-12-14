import { randomBytes, randomUUID } from 'node:crypto'

// 目录单条更新通常只改变这一条的位置。未变化行的相对顺序完全一致时，
// 只需发出变化行的最终下标。手动排序等其它情况仍用显式顺序。
function orderPatch(base, rows, changed, removed) {
  const touched = new Set(removed)
  for (const row of changed) touched.add(row.id)
  const positions = []
  let cursor = 0
  for (const [index, row] of rows.entries()) {
    if (touched.has(row.id)) {
      positions.push(index)
      continue
    }
    while (cursor < base.length && touched.has(base[cursor].id)) cursor++
    if (base[cursor++]?.id !== row.id) return null
  }
  return { positions, total: rows.length }
}

/** 仅缓存少量进程内版本：正常刷新只发送变更行，首次连接和版本过期发送完整索引。 */
export function createSessionListVersions({ maxVersions = 4, generation = randomUUID() } = {}) {
  let sequence = 0
  let current = null
  const versions = new Map()

  return function listSessions(
    rows,
    { since = '', delta = false, compactOrder = false, cacheIndex = false } = {}
  ) {
    if (current?.rows !== rows) {
      const signatures = new Map(rows.map((row) => [row.id, JSON.stringify(row)]))
      current = { rows, signatures, etag: `${generation}:${++sequence}` }
      versions.set(current.etag, current)
      while (versions.size > Math.max(1, maxVersions)) versions.delete(versions.keys().next().value)
    }
    const { etag } = current
    // 每个版本独立密钥，只在客户端明确请求恢复目录时发送。旧基线过期时
    // 不再开放其密钥，返回当前全量即可。
    const cached = cacheIndex && versions.get(since)
    let cache
    if (cacheIndex) {
      current.key ??= randomBytes(32).toString('base64')
      cache = { indexCache: { key: current.key, baseKey: cached?.key } }
    }
    if (since === etag) return { sessions: [], etag, unchanged: true, ...cache }
    const base = delta && versions.get(since)
    if (base) {
      const changed = rows.filter(
        (row) => base.signatures.get(row.id) !== current.signatures.get(row.id)
      )
      const removed = [...base.signatures.keys()].filter((id) => !current.signatures.has(id))
      if (changed.length < rows.length / 2 || !rows.length) {
        const compact = compactOrder ? orderPatch(base.rows, rows, changed, removed) : null
        return {
          ...cache,
          sessions: changed,
          removed,
          ...(compact ?? { order: rows.map((row) => row.id) }),
          delta: true,
          baseEtag: since,
          etag,
          unchanged: false
        }
      }
    }
    return { sessions: rows, delta: false, etag, unchanged: false, ...cache }
  }
}
