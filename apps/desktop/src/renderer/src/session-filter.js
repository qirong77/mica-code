/**
 * 侧栏顶部的快捷筛选。
 *
 * 时间档（`SESSION_FILTER_MODES`）互斥：同一时刻只问「最近多久」，把它们做成可以叠加
 * 的条件，用户每换一次档都得重新读一遍「我现在到底筛的是什么」，而这一屏本来就是为了
 * 把几十条历史缩到一小撮。
 *
 * 档位定义在 `@packages/mica-web-shared/session-search`，**浏览侧栏与搜索共用同一组**：
 * 两处各写一套时，一边是几档小时、一边是今天/3 天，同一个问题要学两遍，还会出现
 * 「搜完回来档位全变了」。档位只有这么多——侧栏就 260px，再多档按钮只能换行或缩成一团。
 *
 * 「本机」不是时间档，而是另一条轴上的常驻开关（默认打开，和任何一档时间一起生效）：
 * 它不回答「最近多久」，只回答「谁写下的」，判定在 `localOnlySessions`。
 */
export {
  SESSION_TIME_RANGES as SESSION_FILTER_MODES,
  sessionTimeRange as sessionFilterMode
} from '@packages/mica-web-shared/session-search.js'

import { sessionTimeSinceMs, sessionTimeRange } from '@packages/mica-web-shared/session-search.js'

/**
 * 一条会话是否落在这一档里：`hours` 为 0（全部）时谁都在里面，其余只看最近一次
 * 更新时间是否落在那个滚动窗口内。时间戳缺失 / 非法一律不算最近——宁可漏掉一条
 * 也不要把半年前的会话顶进「4 小时」。
 */
export function matchesSessionFilter(session, modeId, { now = Date.now() } = {}) {
  const { hours } = sessionTimeRange(modeId)
  if (!hours) return true
  const updatedAt = Number(session?.updatedAtMs)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false
  return updatedAt >= sessionTimeSinceMs(modeId, now)
}

export function filterSessions(sessions, modeId, options) {
  const list = Array.isArray(sessions) ? sessions : []
  if (!sessionTimeRange(modeId).hours) return list
  return list.filter((session) => matchesSessionFilter(session, modeId, options))
}

/**
 * 项目（工作目录）筛选：空字符串表示不筛。会话按 `cwd` 归属，草稿也一样——拖动前它就是
 * 某个目录下的新对话，没理由因为还没落盘就从「只看这个项目」里豁免。
 */
export function filterByCwd(items, cwd) {
  const list = Array.isArray(items) ? items : []
  if (!cwd) return list
  return list.filter((item) => item?.cwd === cwd)
}

/** 目录的最后一段：侧栏只有 260px，项目芯片只放得下名字，完整路径放在 title 里。 */
export function cwdLabel(cwd) {
  const trimmed = String(cwd || '').replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return trimmed.slice(index + 1) || trimmed
}

/**
 * 「本机」开关：别的电脑建下的会话在侧栏带 `remoteSource`（宿主按创建机器判定，见
 * host/session-sync-state.js），它就是「不是本机」的唯一判据。读不出本机身份时宿主
 * 不给任何行标来源，缺创建机器的老会话也一样——两者都算本机，不因为判不出来就藏起来。
 *
 * 没有外机会话时原样返回同一个数组：绝大多数用户从来不开同步，这份过滤不该让列表
 * 每帧都换一个新引用。
 */
export function localOnlySessions(sessions) {
  const list = Array.isArray(sessions) ? sessions : []
  if (!list.some((session) => session?.remoteSource)) return list
  return list.filter((session) => !session?.remoteSource)
}

/**
 * 草稿（新建但还没落盘的新对话）没有 updatedAt 可比，所以不能进 `filterSessions`。
 * 但它们只可能是「刚刚开的」：窗口一生效就全都算在里面——否则刚点完「新对话」再切到
 * 4 小时档，这一条会从侧栏里凭空消失，看起来像会话丢了。「全部」档不用它们，那时列表
 * 还是分区树，草稿本来就在 Recent 顶上。
 */
export function filterDrafts(drafts, modeId) {
  const list = Array.isArray(drafts) ? drafts : []
  return sessionTimeRange(modeId).hours ? list : []
}
