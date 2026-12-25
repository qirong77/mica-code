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
 * 机器不是时间档，而是另一条轴上的具体选择（默认全部机器，和任何一档时间一起生效）：
 * 它不回答「最近多久」，只回答「谁写下的」，判定在 `filterSessionsByMachine`。
 */
export {
  SESSION_TIME_RANGES as SESSION_FILTER_MODES,
  sessionTimeRange as sessionFilterMode
} from '@packages/mica-web-shared/session-search.js'

import { sessionTimeSinceMs, sessionTimeRange } from '@packages/mica-web-shared/session-search.js'
import { byUpdatedDesc } from './session-dnd'

export const ACTIVITY_LABELS = {
  awaiting: '等你', running: '运行中', unread: '未读', error: '异常'
}

// 只统计行本身的状态。折叠父节点代显的点不能再算一个任务。
export function sessionActivityGroups(sessions, drafts, sessionState, draftState) {
  const groups = Object.fromEntries(
    Object.keys(ACTIVITY_LABELS).map((key) => [key, { sessions: [], drafts: [] }])
  )
  for (const item of sessions) groups[sessionState(item)]?.sessions.push(item)
  for (const item of drafts) groups[draftState(item)]?.drafts.push(item)
  return groups
}

// 机器和项目限定整个视图。时间只裁剪历史；等你、运行中不因超过 4h 而消失。
// 每档都把当前任务与历史分开。只改变投影，不写入分组或手动排序。
export function sessionFocusView({ sessions, drafts, cwd, mode, now, sessionState, draftState }) {
  const scoped = filterByCwd(sessions, cwd)
  const scopedDrafts = filterByCwd(drafts, cwd)
  const groups = sessionActivityGroups(scoped, scopedDrafts, sessionState, draftState)
  groups.unread.sessions = filterSessions(groups.unread.sessions, mode, { now })
  groups.error.sessions = filterSessions(groups.error.sessions, mode, { now })
  // 沿用冻结的排序时刻，流式检查点更新不会让并发任务互换位置。
  groups.awaiting.sessions.sort(byUpdatedDesc)
  groups.running.sessions.sort(byUpdatedDesc)
  const tasks = [...groups.awaiting.sessions, ...groups.running.sessions]
  const taskDrafts = [...groups.awaiting.drafts, ...groups.running.drafts]
  const taskIds = new Set(tasks.map((row) => row.id))
  const liveDrafts = new Set(taskDrafts)
  const recent = filterSessions(scoped, mode, { now })
  return {
    groups,
    tasks,
    taskDrafts,
    taskIds,
    history: tasks.length ? recent.filter((row) => !taskIds.has(row.id)) : recent,
    historyDrafts: taskDrafts.length ? scopedDrafts.filter((row) => !liveDrafts.has(row)) : scopedDrafts
  }
}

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
 * 按创建机器筛选。`all` 原样返回；本机选中时也保留没有来源标记的历史会话，读不出机器
 * 清单时更不能把它们当成“别处来的”藏掉。
 */
export function filterSessionsByMachine(sessions, machineId, localMachineId) {
  const list = Array.isArray(sessions) ? sessions : []
  if (!machineId || machineId === 'all') return list
  if (machineId === localMachineId) return list.filter((session) => !session?.remoteSource)
  return list.filter((session) => session?.remoteSource?.machineId === machineId)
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
