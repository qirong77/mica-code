import { describe, expect, it } from 'bun:test'
import {
  canReuseVisualTranscript,
  historyMessages,
  mergeArchivedMessageTimes,
  messageTimeLabel,
  restoreReplayedTranscript
} from './ChatView'

// 复现线上那一轮的数值：存档里助手完成于 …871688，页面上（step_finish 到达的本地时刻）
// 是 …872001——正好跨了一秒，脚注显示错的秒数。
const ARCHIVED_SENT = 1795968863268
const ARCHIVED_FINISHED = 1795968871688
const LIVE_FINISHED = 1795968872001

const user = (id, text, sentAt) => ({
  id,
  kind: 'message',
  role: 'user',
  text,
  done: true,
  ...(sentAt == null ? {} : { sentAt })
})
const assistant = (id, text, finishedAt) => ({
  id,
  kind: 'message',
  role: 'assistant',
  text,
  done: true,
  startedAt: 7,
  updatedAt: 8,
  ...(finishedAt == null ? {} : { finishedAt })
})
const reasoning = (id, text) => ({
  id,
  kind: 'reasoning',
  role: 'assistant',
  text,
  resumableThinking: true
})
const tool = (id, callID) => ({
  id,
  kind: 'tool',
  role: 'tool',
  tool: { tool: 'run_shell', callID }
})

const disk = (rows) => historyMessages(rows, 's')

describe('mergeArchivedMessageTimes', () => {
  it('takes the archived finish time for the reply that is kept on screen', () => {
    // 视觉侧：用户行来自本地按键/宿主 startedAt，助手行来自 step_finish 的本地时刻
    const visual = [
      user('msg-1', '你好', ARCHIVED_SENT),
      reasoning('thought-1', '想一想'),
      tool('tool-1', 'c1'),
      assistant('msg-2', '你好！有什么可以帮你？', LIVE_FINISHED)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: ARCHIVED_SENT },
      { role: 'assistant', text: '你好！有什么可以帮你？', finishedAt: ARCHIVED_FINISHED }
    ])

    expect(canReuseVisualTranscript(visual, persisted)).toBe(true)
    // 跨秒：不合并的话脚注会写成 …32 秒
    expect(messageTimeLabel(LIVE_FINISHED, 'assistant').chip).not.toBe(
      messageTimeLabel(ARCHIVED_FINISHED, 'assistant').chip
    )

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[3].finishedAt).toBe(ARCHIVED_FINISHED)
    expect(messageTimeLabel(merged[3].finishedAt, 'assistant').chip).toBe(
      messageTimeLabel(ARCHIVED_FINISHED, 'assistant').chip
    )
    // 只换时间：id、正文、耗时字段都在，工具与思考行原样保留（磁盘里没有它们）
    expect(merged[3]).toMatchObject({
      id: 'msg-2',
      text: '你好！有什么可以帮你？',
      startedAt: 7,
      updatedAt: 8
    })
    expect(merged[0]).toBe(visual[0])
    expect(merged[1]).toBe(visual[1])
    expect(merged[2]).toBe(visual[2])
    expect('finishedAt' in merged[1]).toBe(false)
    expect('sentAt' in merged[2]).toBe(false)
  })

  it('calibrates the send time of the user row from the archive', () => {
    const visual = [
      user('msg-1', '你好', ARCHIVED_SENT + 31),
      assistant('msg-2', '回答', LIVE_FINISHED)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: ARCHIVED_SENT },
      { role: 'assistant', text: '回答', finishedAt: ARCHIVED_FINISHED }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[0].sentAt).toBe(ARCHIVED_SENT)
    expect(merged[0].id).toBe('msg-1')
  })

  it('keeps repeated text aligned per turn instead of matching by text', () => {
    const visual = [
      user('m1', '你好', 1_000),
      assistant('a1', '第一轮回答', 1_100),
      user('m2', '你好', 2_000),
      assistant('a2', '第一轮回答', 2_100)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_001 },
      { role: 'assistant', text: '第一轮回答', finishedAt: 1_101 },
      { role: 'user', text: '你好', sentAt: 2_001 },
      { role: 'assistant', text: '第一轮回答', finishedAt: 2_101 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect([
      merged[0].sentAt,
      merged[1].finishedAt,
      merged[2].sentAt,
      merged[3].finishedAt
    ]).toEqual([1_001, 1_101, 2_001, 2_101])
  })

  it('gives every assistant segment its own archived time, never one turn time for all', () => {
    // 一轮里被工具调用夹开的两段回答：磁盘上也是两条助手消息，各有自己的完成时刻
    const visual = [
      user('m1', '查一下', 1_000),
      assistant('a1', '我先看看目录。', 1_500),
      tool('t1', 'c1'),
      assistant('a2', '找到了。', 1_900)
    ]
    const persisted = disk([
      { role: 'user', text: '查一下', sentAt: 1_000 },
      { role: 'assistant', text: '我先看看目录。', finishedAt: 1_420 },
      { role: 'assistant', text: '找到了。', finishedAt: 1_880 }
    ])

    expect(canReuseVisualTranscript(visual, persisted)).toBe(true)
    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[1].finishedAt).toBe(1_420)
    expect(merged[3].finishedAt).toBe(1_880)
  })

  it('maps a kept row that covers several archived rows to the last of them', () => {
    const visual = [user('m1', '你好', 1_000), assistant('a1', '前半后半', 1_900)]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '前半', finishedAt: 1_500 },
      { role: 'assistant', text: '后半', finishedAt: 1_880 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    // 这一整块正文结束于「后半」，所以取它的完成时刻
    expect(merged[1].finishedAt).toBe(1_880)
  })

  it('leaves rows it cannot line up untouched', () => {
    const visual = [
      user('m1', '你好', 1_000),
      assistant('a1', '被改过的回答', 1_900),
      assistant('a2', '另一段', 2_900)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '存档里的回答', finishedAt: 1_500 }
    ])

    // 正文对不上时调用方根本不会复用视觉 transcript，这里只验证函数本身不乱动
    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[1]).toBe(visual[1])
    expect(merged[2]).toBe(visual[2])
  })

  it('keeps the local time when the archive never recorded one', () => {
    // 旧会话没有 sentAt / finishedAt：不能借这一轮的时间补上一个
    const visual = [user('m1', '你好', 1_000), assistant('a1', '回答', 1_900)]
    const persisted = disk([
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '回答' }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged).toBe(visual)
    expect(merged[0].sentAt).toBe(1_000)
    expect(merged[1].finishedAt).toBe(1_900)
  })

  it('drops an unrepresentable archived value instead of taking it', () => {
    const visual = [user('m1', '你好', 1_000), assistant('a1', '回答', 1_900)]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1e20 },
      { role: 'assistant', text: '回答', finishedAt: 8.64e15 + 1 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged).toBe(visual)
  })

  it('takes the archived turn duration instead of the locally measured one', () => {
    // 实时那一份耗时是本地 step_finish 现算的；存档里是宿主记的，重开后应以后者为准
    const visual = [
      user('m1', '你好', 1_000),
      { ...assistant('a1', '回答', 1_900), turnDurationMs: 8_420 }
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '回答', finishedAt: 1_820, turnDurationMs: 8_311 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[1].turnDurationMs).toBe(8_311)
  })

  it('keeps the local turn duration when the archive has none', () => {
    const visual = [
      user('m1', '你好', 1_000),
      { ...assistant('a1', '回答', 1_900), turnDurationMs: 8_420 }
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '回答', finishedAt: 1_820 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[1].finishedAt).toBe(1_820)
    expect(merged[1].turnDurationMs).toBe(8_420)
  })

  it('returns the same list when nothing needs calibrating', () => {
    const visual = [user('m1', '你好', 1_000), assistant('a1', '回答', 1_900)]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '回答', finishedAt: 1_900 }
    ])

    expect(mergeArchivedMessageTimes(visual, persisted)).toBe(visual)
  })

  it('refuses to align transcripts of different length (paged history)', () => {
    const visual = [
      user('m1', '你好', 1_000),
      assistant('a1', '回答', 1_900),
      user('m2', '再问一句', 2_000)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_000 },
      { role: 'assistant', text: '回答', finishedAt: 1_900 }
    ])

    expect(mergeArchivedMessageTimes(visual, persisted)).toBe(visual)
  })

  it('leaves notices and reasoning rows without a time of their own', () => {
    const visual = [
      user('m1', '你好', 1_000),
      { id: 'n1', kind: 'notice', role: 'notice', text: '已压缩上下文', variant: 'compact' },
      assistant('a1', '回答', 1_900)
    ]
    const persisted = disk([
      { role: 'user', text: '你好', sentAt: 1_001 },
      { role: 'notice', text: '已压缩上下文', variant: 'compact' },
      { role: 'assistant', text: '回答', finishedAt: 1_820 }
    ])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[1]).toBe(visual[1])
    expect('sentAt' in merged[1]).toBe(false)
    expect('finishedAt' in merged[1]).toBe(false)
    expect(merged[2].finishedAt).toBe(1_820)
  })

  it('does not calibrate a picture-only message: nothing left to compare', () => {
    // 两边归一化后都是空串，等于没有可比证据——宁可留着本地时刻，也不猜这一行是不是同一条
    const visual = [user('m1', '[Image](/tmp/a.png)', 1_000), assistant('a1', '看到了', 1_900)]
    const pictureOnly = disk([
      { role: 'user', text: '[图片]', sentAt: 1_001 },
      { role: 'assistant', text: '看到了', finishedAt: 1_820 }
    ])

    const merged = mergeArchivedMessageTimes(visual, pictureOnly)

    expect(merged[0].sentAt).toBe(1_000)
    expect(merged[1].finishedAt).toBe(1_820)
  })

  it('still calibrates a message that keeps text next to its picture', () => {
    const visual = [user('m1', '[Image](/tmp/a.png) 看看这个', 1_000)]
    const persisted = disk([{ role: 'user', text: '[图片] 看看这个', sentAt: 1_001 }])

    const merged = mergeArchivedMessageTimes(visual, persisted)

    expect(merged[0].sentAt).toBe(1_001)
  })
})

describe('restoreReplayedTranscript', () => {
  it('calibrates a just-finished reply after buffered events rebuilt it, preserving live notices', () => {
    const archived = disk([
      { role: 'user', text: '请只回复「已记下」。', sentAt: 1_031 },
      { role: 'assistant', text: '已记下', finishedAt: 4_510, turnDurationMs: 3_485 }
    ])
    const progress = { id: 'n1', kind: 'notice', role: 'notice', text: '正在连接' }
    const replay = [archived[0], progress, { ...assistant('a1', '已记下', 4_517), turnDurationMs: 3_491 }]

    const rows = restoreReplayedTranscript(replay, archived, [])

    expect(rows[1]).toBe(progress)
    expect(rows[2]).toMatchObject({ id: 'a1', finishedAt: 4_510, turnDurationMs: 3_485 })
  })

  it('does not give an unfinished stream the timestamp of a matching checkpoint', () => {
    const archived = disk([{ role: 'assistant', text: '回答', finishedAt: 2_000 }])
    const stream = [{ ...assistant('a1', '回答'), done: false }]

    expect(restoreReplayedTranscript(stream, archived, [])).toBe(stream)
  })
})
