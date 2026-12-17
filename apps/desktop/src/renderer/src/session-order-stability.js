/**
 * 侧栏会话排序用的「排序时刻」：运行中的会话冻结，不跟着 checkpoint 一直跳。
 *
 * 为什么需要它：会话的 `updatedAtMs`（本地快照与云端 `sessions.updated_at` 同一口径）
 * 会在每一次运行检查点被推进——模型每输出一段思考就写一次。Recent 与分组fallback
 * 按它倒序排，于是同时开着 5 条会话一起跑时，每一拍轮询/索引推送都会把「刚刚写过
 * 检查点的那一条」顶到最前，几条会话互相踩着往上跳，行只看到侧栏不停重排。
 *
 * 规则（唯一实现在这里）：
 * - 不运行：排序时刻就是它自己的 `updatedAtMs`；
 * - 刚进入运行：采用这一刻的 `updatedAtMs`（用户发消息，会话就此顶到前面一次）；
 * - 运行中：沿用进入运行时的值（检查点只推进 `updatedAtMs`，不动排序）；
 * - 跑完：回到不运行的分支，一次采用最终时间（刚结束的排到最前）。
 *
 * 于是每条会话一次运行最多挪两次（开始、结束），并发运行时不会互相顶。
 *
 * 状态是一张 `id -> { at, running }` 的 Map，由调用方持有（组件里是 ref）并原地
 * 更新：`rows` 每次轮询都是新数组，状态不跟着重建。
 */

function updatedAtOf(row) {
  const value = Number(row?.updatedAtMs)
  return Number.isFinite(value) && value > 0 ? value : 0
}

function isRunning(row) {
  return row?.remoteRunning === true || row?.running === true
}

/**
 * 给每行算出排序时刻并写进 `orderAtMs`（只有和 `updatedAtMs` 不同才另挂一份，
 * 其它行原样返回，避免每拍都换掉整份行对象）。不在 `rows` 里的 id 从状态里清掉。
 */
export function withStableSessionOrder(rows, state) {
  const list = Array.isArray(rows) ? rows : []
  const clock = state instanceof Map ? state : new Map()
  const alive = new Set()
  const out = list.map((row) => {
    if (!row?.id) return row
    alive.add(row.id)
    const updatedAtMs = updatedAtOf(row)
    const running = isRunning(row)
    const previous = clock.get(row.id)
    let at
    if (running) {
      at = previous?.running && Number.isFinite(previous.at) ? previous.at : updatedAtMs
    } else {
      at = updatedAtMs
    }
    clock.set(row.id, { at, running })
    if (at === updatedAtMs) {
      // 排序时刻与更新时间一致时不需要额外字段：byUpdatedDesc 直接读 updatedAtMs。
      if (row.orderAtMs === undefined) return row
      const rest = { ...row }
      delete rest.orderAtMs
      return rest
    }
    return row.orderAtMs === at ? row : { ...row, orderAtMs: at }
  })
  for (const id of [...clock.keys()]) {
    if (!alive.has(id)) clock.delete(id)
  }
  return out
}

/** 侧栏排序读的时刻：冻结过的运行中会话读 `orderAtMs`，其余读 `updatedAtMs`。 */
export function sessionOrderTime(session) {
  const frozen = Number(session?.orderAtMs)
  if (Number.isFinite(frozen) && frozen > 0) return frozen
  return updatedAtOf(session)
}
