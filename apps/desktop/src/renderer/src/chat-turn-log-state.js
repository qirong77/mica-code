/**
 * 回合日志停靠区的全局展开偏好。
 *
 * 这不是当前会话或当前轮次的临时状态：用户手动展开后，所有会话都沿用这个选择。
 * 没有偏好时必须保持收起，运行状态变化不能偷偷改写它。
 */
export const TURN_LOG_OPEN_STATE_KEY = 'turnLogOpen'
export const DEFAULT_TURN_LOG_OPEN = false

export function turnLogContentCollapsed(open) {
  return open !== true
}

export function toggleTurnLogOpen(open) {
  return open !== true
}

/**
 * 标题行的状态词。三档都取自宿主已经给出的状态，这里只负责换成一句话。
 *
 * `waiting` 是这一轮停在某个 `ctx.ask` 上（Ask 卡片就立在输入框上方）：此刻模型没有
 * 在想，等的是用户。全写「模型思考中」会让这一行在等选择时还声称它正往下跑。
 * 正常结束的日志整块隐藏，所以最后那一档实际只会是中断后留着回看的那一份。
 */
export function turnLogHeadLabel({ running = false, waiting = false, interrupted = false } = {}) {
  if (waiting) return '等你选择'
  if (running) return '正在思考'
  return interrupted ? '本轮已中断' : '本轮'
}

/**
 * 标题行右侧那份摘要：步数 + 耗时。
 *
 * 两段都只在真有数的时候出现：
 * - 一轮刚开跑、还没产出第一条活动时步数是 0，写「0 步」只是给标题行添一个空数字，
 *   此刻该说的只有状态词；
 * - 耗时取不到（`null`）或正好是 0——首条活动与收尾时刻相同，单条活动的中断轮、
 *   历史轮次里只剩一行的那种都是这样——写成「0ms」比不写更让人以为算错了。
 *
 * 只做拼接与取舍，措辞仍归调用方：耗时怎么格式化由渲染层那份 `formatLogElapsed` 决定。
 */
export function turnLogHeadMeta({ steps = 0, elapsed = '' } = {}) {
  const parts = []
  if (Number(steps) > 0) parts.push(`${Number(steps)} 步`)
  if (elapsed) parts.push(elapsed)
  return parts.join(' · ')
}

/**
 * 停靠区里最新那一块活动，是不是「这一轮」的。
 *
 * 按下发送到模型吐出第一段思考之间有一段空白（几百毫秒到几秒）：这时最新一块活动
 * 仍属于上一轮，可 `running` 已经是这一轮的 true。照旧把它的原文与耗时挂在
 * 「正在思考」旁边，等于说这一轮刚开始就干了上一轮那些事，耗时还会从上一轮的起点
 * 继续往上走。所以标题行的摘要只跟随属于当前轮次的那一块活动，其余时刻只留状态词。
 *
 * 轮次键取自活动行自己的 `turnId`（拿不到时是空串），当前轮次键取自宿主的 `step_start`
 * （按下发送后是 `pending:<乐观 id>`），两边同源，空串与空串也算同一轮。
 */
export function turnLogHeadFollowsTurn({ roundKey = '', turnKey = '' } = {}) {
  return String(roundKey ?? '') === String(turnKey ?? '')
}
