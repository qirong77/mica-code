/**
 * 停靠区里「轮次」的排布规则。
 *
 * 模型的思考是按段推送的：每调一次工具就断一次。一段一行会把同一轮的想法拆成一叠
 * 碎块，所以同一轮的思考合并成**一个块**（`mergeTurnThinking`），持续追加。
 *
 * 轮次之间的关系也一样：停靠区原来只显示正在跑的那一轮，跑完就整块清空，模型想过
 * 什么全不见了。所以按轮次分组（`groupActivityRounds`），历史轮次在停靠区里各收成
 * 一行，停靠区展开时最新一轮摊开——一轮跑完不会消失，也不会被下一轮的思考顶掉。
 */

import { turnLogHeadFollowsTurn } from './chat-turn-log-state'

const ROUND_NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

export function isActivityMessage(message) {
  return message?.kind === 'reasoning' || message?.kind === 'tool'
}

/** 活动行归属的轮次键：拿不到 `step_start`（重放缓冲被挤掉）时是空串，单独成块。 */
export function turnActivityKey(message) {
  return message?.turnId || ''
}

// 不同轮次可能复用同一个 callID。更新旧轮的工具行会让新计划在实时界面缺席，
// 切回会话只重放本轮时才出现。
export function findTurnToolIndex(messages, turnId, callID) {
  return messages.findLastIndex(
    (message) =>
      message.kind === 'tool' &&
      turnActivityKey(message) === (turnId ?? '') &&
      message.tool.callID === callID
  )
}

/** 停靠区最多留几轮（含最新一轮）：再往前的轮次已经翻过去了，留着只是把列表拉长。 */
export const MAX_TURN_LOG_ROUNDS = 6

/**
 * 同一轮里**相邻**的思考合成一块，其余顺序原样保留：模型每调一次工具，思考就断成
 * 一段，段与段之间夹着工具行。跨工具行去合并会把后面所有思考都提到最前面，工具行
 * 全被挤到末尾——那不是原来的排版。相邻段之间没有别的行，合起来才只是「一段很长
 * 的思考」，顺序一点没动。
 *
 * 合并后的文本取各段的**当前**内容，所以正在流式增长的那一段每帧都在里面，块只会
 * 往后长，不会跳。
 */
export function mergeTurnThinking(messages) {
  const rows = Array.isArray(messages) ? messages : []
  const merged = []
  // 上一个输出行还是思考、且属于同一轮，就并进去；中间夹过任何别的行都重新起一块。
  let open = null
  for (const message of rows) {
    if (message?.kind !== 'reasoning') {
      open = null
      merged.push({ message })
      continue
    }
    const text = String(message.text ?? '').trim()
    if (open && open.key === turnActivityKey(message)) {
      if (text) open.message.text = open.message.text ? `${open.message.text}\n\n${text}` : text
      continue
    }
    open = { key: turnActivityKey(message), message: { ...message, text } }
    merged.push(open)
  }
  return merged.map((entry) => entry.message)
}

/**
 * 按轮次把活动行分组，保持出现顺序。最后一组就是「最新一轮」，停靠区展开时把它摊开，
 * 其余各收成一行。
 *
 * 只保留最后 `limit` 轮：单轮的思考与工具行本来就多，整场会话全挂在停靠区里会让
 * 这块日志越来越长、越滚越深。
 */
export function groupActivityRounds(messages, { limit = MAX_TURN_LOG_ROUNDS } = {}) {
  const rounds = []
  let current = null
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isActivityMessage(message)) continue
    const key = turnActivityKey(message)
    if (!current || current.key !== key) {
      current = { key, messages: [] }
      rounds.push(current)
    }
    current.messages.push(message)
  }
  const kept = limit > 0 && rounds.length > limit ? rounds.slice(-limit) : rounds
  return kept.map((round, index) => ({ ...round, label: roundLabel(index + 1) }))
}

/**
 * 思考块在回复流里的落点：每一轮**最后一条**可见消息之后。
 *
 * 模型出了正文就先读回复，过程收在回复下面。返回的是消息对象本身而不是 id：
 * 重放 / 恢复后的 id 不保证与内存里那份一致。还没有可见消息的轮次不在表里，
 * 由调用方把它放到回复流末尾。
 */
export function thinkingBlockAnchors(messages) {
  const anchors = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || isActivityMessage(message)) continue
    anchors.set(message.turnId ?? '', message)
  }
  return anchors
}

/**
 * 回复流里思考块的排布。
 *
 * 一轮的思考落在该轮**最后一条可见消息之后**（`thinkingBlockAnchors`），跑完的轮次把
 * 入口收进那段回复的脚注，只有从脚注点开时才铺出 `panel` 形态。
 *
 * 这里唯一需要守的约束是**这一行只挂一个块**。除了正在跑的那一轮，历史里恢复的中断
 * 思考、中断在半路还没有回复可挂的轮次同样要入口，它们各自成块之后就会并排成两段原文：
 * 上面一个 `Thought`、下面一个 `Thinking`，读者分不清哪个是这一轮的思考。所以旧轮次
 * 只在流里没有别的块时，才由「最新那条没有脚注可挂的轮次」占这一行。
 *
 * 返回的是按顺序排好的行：对话行 `{ type: 'message', message, footnote }`（`footnote`
 * 表示这一行带脚注入口）与思考块
 * `{ type: 'thinking', round, panel, collapsed, running, latest }`。
 */
export function planThinkingFlow(
  messages,
  { rounds, thinkingRunning = false, liveTurnKey = '', openKey = null, following = false } = {}
) {
  const rows = Array.isArray(messages) ? messages : []
  let activityRounds = Array.isArray(rounds) ? rounds : []
  // 观察者可能先收到租约，或只拿到工具状态。用空的展示块等第一帧，不写入消息。
  if (following && thinkingRunning && activityRounds.at(-1)?.key !== liveTurnKey) {
    activityRounds = [...activityRounds, { key: liveTurnKey, messages: [] }]
  }
  const latestRound = activityRounds[activityRounds.length - 1] ?? null
  // 新一轮刚开跑、还没产出自己的活动时，最新一块仍属于上一轮：这时候不能把它当成
  // 这一轮的思考，否则标题行的「Thinking」下面铺的是上一轮的原文。中断留下的那份
  // 续跑思考是例外——它马上会被并进这一轮。
  const latestRoundResumable = Boolean(
    latestRound?.messages.some(
      (message) => message?.kind === 'reasoning' && message.resumableThinking
    )
  )
  const latestThinkingRound =
    thinkingRunning &&
    latestRound &&
    !turnLogHeadFollowsTurn({ roundKey: latestRound.key, turnKey: liveTurnKey }) &&
    !latestRoundResumable
      ? null
      : latestRound
  const liveKey = thinkingRunning ? (latestThinkingRound?.key ?? null) : null
  const thinkingRounds = new Map()
  for (const round of activityRounds) {
    if ((following && round.key === liveKey) || round.messages.some((message) => message?.kind === 'reasoning')) {
      thinkingRounds.set(round.key, round)
    }
  }
  const anchors = thinkingBlockAnchors(rows)
  // 脚注只挂在**这一轮回复的最后一段**上：前面几段的脚注本来就被 CSS 隐掉了，挂上去
  // 也点不到。正在跑的那一轮由流里的块承担，不挂脚注。
  const footnotedKeys = new Set()
  for (const [key, round] of thinkingRounds) {
    if (round.key === liveKey) continue
    const anchor = anchors.get(key)
    if (anchor?.kind === 'message' && anchor.role === 'assistant') footnotedKeys.add(key)
  }
  const footnoteOf = (message) => {
    if (message.kind !== 'message' || message.role !== 'assistant') return null
    const turnKey = message.turnId ?? ''
    if (!footnotedKeys.has(turnKey)) return null
    return anchors.get(turnKey) === message ? turnKey : null
  }
  let flowKey = liveKey
  if (flowKey == null) {
    for (let index = activityRounds.length - 1; index >= 0; index -= 1) {
      const round = activityRounds[index]
      if (!thinkingRounds.has(round.key) || footnotedKeys.has(round.key)) continue
      flowKey = round.key
      break
    }
  }
  const block = (round, { panel = false, collapsed = false } = {}) => ({
    type: 'thinking',
    round,
    panel,
    collapsed,
    running: round.key === liveKey,
    latest: round.key === latestThinkingRound?.key
  })
  const out = []
  const inserted = new Set()
  for (const message of rows) {
    const footnote = footnoteOf(message)
    if (!isActivityMessage(message))
      out.push({ type: 'message', message, footnote: footnote != null })
    const turnKey = message.turnId ?? ''
    const round = thinkingRounds.get(turnKey)
    if (!round || anchors.get(turnKey) !== message || inserted.has(turnKey)) continue
    inserted.add(turnKey)
    if (round.key === liveKey) {
      out.push(block(round))
      continue
    }
    if (openKey === round.key) {
      out.push(block(round, { panel: true }))
      continue
    }
    // 落点不是一段回复（notice / 用户消息）时没有脚注可挂：这一轮的思考只能由块自己
    // 承担，收成一行等读者点开。但流里已经有一个块时不再并排挂第二个。
    if (footnote == null && round.key === flowKey) out.push(block(round, { collapsed: true }))
  }
  // 没有回复落点的轮次（中断在半路、只有工具没有正文）连落点都没有：它的入口只能是
  // 块自己，否则这段思考在界面上完全消失。
  for (const round of activityRounds) {
    if (inserted.has(round.key) || round.key !== flowKey) continue
    if (
      !round.messages.some((message) => message?.kind === 'reasoning' && message.resumableThinking)
    )
      continue
    inserted.add(round.key)
    // 正在跑的那一轮由这个块承担：它得是摊开的，收着的「Thinking」看起来像没在跑。
    out.push(block(round, { collapsed: round.key !== liveKey }))
  }
  const latestBlock = latestThinkingRound ? thinkingRounds.get(latestThinkingRound.key) : null
  if (latestBlock && latestBlock.key === flowKey && !inserted.has(flowKey)) {
    inserted.add(flowKey)
    out.push(block(latestBlock, { collapsed: flowKey !== liveKey }))
  }
  return out
}

/** 「轮次一」这样的位置名：位置在停靠区里，不在整场会话里。 */
export function roundLabel(index) {
  const numeral = ROUND_NUMERALS[index - 1]
  return `轮次${numeral ?? index}`
}

/**
 * 这一轮活动行的收尾时刻：最后一条已完成的行的时间。
 *
 * 历史轮次拿它当「现在」算耗时——再用 `Date.now()` 算，会把那一轮的耗时报成
 * 「到现在为止」，越看越离谱。
 */
export function turnActivitySettledAt(messages) {
  let settled = null
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isActivityMessage(message)) continue
    const candidates =
      message.kind === 'tool'
        ? [message.tool?.finishedAt, message.tool?.updatedAt]
        : [message.updatedAt]
    for (const value of candidates) {
      if (Number.isFinite(value) && (settled == null || value > settled)) settled = value
    }
  }
  return settled
}

/**
 * 停靠区右上角那个开关的文案：这一轮在停靠区里的位置。
 *
 * 位置只在停靠区里成立（只留最近 `MAX_TURN_LOG_ROUNDS` 轮），所以与 `roundLabel`
 * 用同一套数字，不假装是整场会话的第几轮。停靠区在回合结束后仍留着上一轮，
 * 那时候说「正在进行」就是假的，所以按运行状态换说法。
 */
export function roundSwitchLabel(index, running) {
  const numeral = ROUND_NUMERALS[index - 1] ?? index
  return running ? `正在进行第${numeral}轮思考` : `共${numeral}轮思考`
}
