/**
 * 每轮耗时挂在哪一行：给会话历史里「这一轮最后一条有完成时刻的助手正文行」补上
 * `turnDurationMs`，界面因此能在底部那一行说「已完成 N 秒」。
 *
 * 唯一依据是会话快照里已经落盘的 `turnTimings`（`startedAt` / `endedAt` / `outcome`，
 * 见 `packages/mica-common/turnTiming.ts`）。不另存一份总时长，也不自己重算：
 * 起点是宿主收到这一轮的时刻，终点是这一轮结束的时刻。
 *
 * 只绑定正常完成的轮次，而且只绑一条行：
 * - 中止 / 出错（`outcome` 不是 `completed`）的轮次没有「已完成」可言，不打时长；
 * - 一轮里工具前的说明与最终回答是两条行，只给最后那条打，避免同一段时长出现两次；
 * - 行必须有 `finishedAt`（宿主的完成时刻）并且落在这一轮的时间窗里，否则无从证明它
 *   属于这一轮——压缩改写过、旧会话缺时间、排队等待与还没跑完的轮次都不打；
 * - 这一轮没有可绑定的正文（回复被压缩掉、一句话都没留下）就不写，界面显示「不知道」。
 *
 * 纯函数：同一个会话文件每次读出的结果都一样，分页切片不改变行上的字段。
 * 注意它也会被序列化进 `session-reader.js` 的 worker 源码，所以必须自包含
 * （helper 定义在函数体内，不引用模块作用域里的东西）。
 */
export function applyTurnDurations(history, turnTimings) {
  const rows = Array.isArray(history) ? history : []
  const ms = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null
  const turns = []
  for (const record of Array.isArray(turnTimings) ? turnTimings : []) {
    if (!record || typeof record !== 'object') continue
    const startedAt = ms(record.startedAt)
    const endedAt = ms(record.endedAt)
    // 0 毫秒不是一段时长（界面也把它当成没有）：宁可说不知道。
    if (startedAt == null || endedAt == null || endedAt <= startedAt) continue
    // 缺 outcome 的旧记录按「已完成」读，与 normalizeTurnTimings 同一口径。
    if (record.outcome !== undefined && record.outcome !== 'completed') continue
    turns.push({ startedAt, endedAt, durationMs: endedAt - startedAt })
  }
  if (!turns.length) return rows
  turns.sort((left, right) => left.startedAt - right.startedAt)
  let next = rows
  for (const turn of turns) {
    let target = -1
    for (let index = 0; index < next.length; index += 1) {
      const row = next[index]
      if (row?.role !== 'assistant') continue
      const finishedAt = ms(row.finishedAt)
      if (finishedAt == null || finishedAt < turn.startedAt || finishedAt > turn.endedAt) continue
      target = index
    }
    // 没有正文可绑定，或这一行已经属于另一轮（时钟异常导致的窗口重叠）就不动它。
    if (target < 0 || next[target].turnDurationMs !== undefined) continue
    if (next === rows) next = rows.slice()
    next[target] = { ...next[target], turnDurationMs: turn.durationMs }
  }
  return next
}
