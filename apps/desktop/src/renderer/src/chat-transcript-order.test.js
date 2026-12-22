import { describe, expect, it } from 'bun:test'
import { historyBeforeRunReplay, historyMessages, restoreReplayedTranscript } from './ChatView'
import {
  bindTranscriptTurn,
  deliverTranscriptInput,
  insertTranscriptRow,
  removePersistedSystemInput,
  restoreArchivedOrder
} from './chat-transcript-order'

const user = (id, text) => ({ id, kind: 'message', role: 'user', text, done: true })
const assistant = (id, text) => ({ id, kind: 'message', role: 'assistant', text, done: true })

describe('transcript causal ordering', () => {
  it('restores the saved follow-up between the two answers of a single completed turn', () => {
    const archived = historyMessages([
      { role: 'user', text: '[图片] 检查顺序', historySeq: 1, turnId: 'saved' },
      { role: 'assistant', text: '正在验证', historySeq: 164, turnId: 'saved' },
      { role: 'user', text: '进度如何', historySeq: 216, turnId: 'saved', sentAt: 300 },
      { role: 'assistant', text: '已经改好', historySeq: 219, turnId: 'saved', finishedAt: 400 }
    ], 'session')
    const prompt = '[Image](/tmp/a.png) 检查顺序'
    const events = [{ type: 'step_start', turnId: 'live' }, { type: 'step_finish' }]
    let rows = bindTranscriptTurn(historyBeforeRunReplay(archived, prompt), { turnId: 'live', prompt })
    for (const row of [assistant('a1', '正在验证'), assistant('a2', '已经改好')]) {
      rows = insertTranscriptRow(rows, { ...row, turnId: 'live' })
    }
    const restored = restoreReplayedTranscript(rows, archived, events)
    expect(restored.map((row) => row.text)).toEqual(archived.map((row) => row.text))
    expect(restored[2]).toMatchObject({ historySeq: 216, sentAt: 300 })
    expect(restored[3]).toMatchObject({ finishedAt: 400 })
  })

  it('inserts a replayed late answer before later persisted user rows', () => {
    const history = [
      user('a-prompt', 'old prompt'),
      assistant('a-answer', 'old answer'),
      user('b-prompt', 'next prompt'),
      user('c-prompt', 'another prompt')
    ]
    const base = historyBeforeRunReplay(history, 'old prompt')
    const bound = bindTranscriptTurn(base, { turnId: 'turn-a', prompt: 'old prompt' })
    const next = insertTranscriptRow(
      bound,
      { id: 'late-answer', kind: 'message', role: 'assistant', text: 'old answer', turnId: 'turn-a' },
      { turnId: 'turn-a' }
    )
    expect(next.map((row) => row.text)).toEqual(['old prompt', 'old answer', 'next prompt', 'another prompt'])
  })

  it('only advances the insertion point when the queue actually delivers the input', () => {
    const messages = [
      user('prompt', 'prompt'),
      { ...assistant('answer', 'partial'), turnId: 'turn' },
      { ...user('steer', 'continue'), queued: true, turnId: 'turn' },
      user('later', 'later')
    ]
    const waiting = insertTranscriptRow(messages, assistant('a2', 'before delivery'), { turnId: 'turn' })
    expect(waiting.map((row) => row.id)).toEqual(['prompt', 'answer', 'a2', 'steer', 'later'])
    const input = { clientMessageId: 'steer', text: 'continue', timestamp: 300 }
    const delivered = deliverTranscriptInput(waiting, input, 'turn')
    expect(delivered[3]).toMatchObject({ id: 'steer', queued: false, turnId: 'turn', sentAt: 300 })
    expect(deliverTranscriptInput(delivered, input, 'turn')).toBe(delivered)
    const next = insertTranscriptRow(delivered, assistant('a3', 'continued'), { turnId: 'turn' })
    expect(next.map((row) => row.id)).toEqual(['prompt', 'answer', 'a2', 'steer', 'a3', 'later'])
  })

  it('claims saved follow-ups in delivery order and adds one still missing from the checkpoint', () => {
    const prompt = 'question'
    const archived = historyMessages([
      { role: 'user', text: prompt, turnId: 'saved' },
      { role: 'assistant', text: 'one', turnId: 'saved' },
      { role: 'user', text: 'continue', turnId: 'saved', historySeq: 5, sentAt: 120 },
      { role: 'assistant', text: 'two', turnId: 'saved' },
      { role: 'user', text: 'continue', turnId: 'saved', historySeq: 9, sentAt: 220 }
    ], 's')
    let rows = bindTranscriptTurn(historyBeforeRunReplay(archived, prompt), { turnId: 'live', prompt })
    for (const [i, text] of ['one', 'two', 'three'].entries()) {
      rows = insertTranscriptRow(rows, assistant(`a${i}`, text), { turnId: 'live' })
      rows = deliverTranscriptInput(rows, {
        clientMessageId: `q${i}`, text: 'continue', timestamp: (i + 1) * 100
      }, 'live')
    }
    rows = insertTranscriptRow(rows, assistant('last', 'four'), { turnId: 'live' })
    expect(rows.map((row) => row.text)).toEqual([
      prompt, 'one', 'continue', 'two', 'continue', 'three', 'continue', 'four'
    ])
    expect(rows[2]).toMatchObject({ historySeq: 5, sentAt: 120 })
    expect(rows[4]).toMatchObject({ historySeq: 9, sentAt: 220 })
    expect(rows[6]).toMatchObject({ id: 'q2', sentAt: 300 })
  })

  it('keeps event order when step_start has fallen out of the buffer', () => {
    let rows = historyBeforeRunReplay([user('p', 'question'), user('q', 'continue')], 'question')
    rows = insertTranscriptRow(rows, assistant('a', 'one'))
    rows = insertTranscriptRow(rows, assistant('b', 'two'))
    rows = deliverTranscriptInput(rows, { clientMessageId: 'q1', text: 'continue' }, null)
    rows = insertTranscriptRow(rows, assistant('c', 'three'))
    expect(rows.map((row) => row.text)).toEqual(['question', 'one', 'two', 'continue', 'three'])
  })

  it('keeps the saved prefix when the delivery itself predates the replay window', () => {
    const archived = historyMessages([
      { role: 'user', text: 'question', sentAt: 100 },
      { role: 'assistant', text: 'first', finishedAt: 150 },
      { role: 'user', text: 'follow-up', sentAt: 200 },
      { role: 'assistant', text: 'last', finishedAt: 350 }
    ], 's')
    const tail = [{ type: 'tool_use', timestamp: 250 }, { type: 'text', timestamp: 300 }]
    const base = historyBeforeRunReplay(archived, 'question', tail)
    const rows = insertTranscriptRow(base, assistant('a2', 'last'))
    expect(rows.map((row) => row.text)).toEqual(['question', 'first', 'follow-up', 'last'])
  })

  it('replays an identical prompt and follow-up without consuming a later saved turn', () => {
    const input = { type: 'steer_input', clientMessageId: 'q', text: '继续', timestamp: 150 }
    const history = historyMessages([
      { role: 'user', text: '继续', turnId: 'old' },
      { role: 'assistant', text: 'old', turnId: 'old' },
      { role: 'user', text: '继续', turnId: 'saved' },
      { role: 'assistant', text: 'one', turnId: 'saved' },
      { role: 'user', text: '继续', turnId: 'saved' },
      { role: 'assistant', text: 'two', turnId: 'saved' },
      { role: 'user', text: 'next', turnId: 'later' },
      { role: 'assistant', text: 'next answer', turnId: 'later' }
    ], 'session')
    const trimmed = historyBeforeRunReplay(history, '继续', [input])
    let rows = bindTranscriptTurn(trimmed, { prompt: '继续', turnId: 'live' })
    rows = insertTranscriptRow(rows, assistant('a1', 'one'), { turnId: 'live' })
    rows = deliverTranscriptInput(rows, input, 'live')
    rows = insertTranscriptRow(rows, assistant('a2', 'two'), { turnId: 'live' })
    expect(deliverTranscriptInput(rows, input, 'live')).toBe(rows)
    expect(rows.map((row) => row.text)).toEqual(history.map((row) => row.text))
    expect(rows.at(-1)).toBe(history.at(-1))
  })

  it('uses the delivery time to distinguish repeated local prompts without a turn id', () => {
    const rows = [
      { ...user('u1', '继续'), sentAt: 100 },
      assistant('a1', 'first'),
      { ...user('u2', '继续'), sentAt: 210 },
      assistant('a2', 'second')
    ]
    const input = { type: 'steer_input', clientMessageId: 'q', text: '继续', timestamp: 200 }
    const base = historyBeforeRunReplay(rows, '继续', [input])
    expect(base.map((row) => row.id)).toEqual(['u1', 'u2'])
    expect(bindTranscriptTurn(base, { prompt: '继续', turnId: 'live' })[0].turnId).toBe('live')
  })

  it('does not reorder new output against a stale checkpoint with the same row count', () => {
    const rows = [user('p', 'q'), assistant('a1', 'one'), assistant('a2', 'live'), user('u', 'new')]
    const prior = [rows[0], rows[1], user('old', 'previous'), assistant('saved', 'old')]
    expect(restoreReplayedTranscript(rows, prior, [])).toBe(rows)
  })

  it('repairs swapped complete turns even when the role sequence is unchanged', () => {
    const firstUser = user('live-user-1', 'first question')
    const firstAnswer = assistant('live-answer-1', 'first answer')
    const secondUser = user('live-user-2', 'second question')
    const secondAnswer = assistant('live-answer-2', 'second answer')
    const visual = [secondUser, secondAnswer, firstUser, firstAnswer]
    const archived = [
      user('saved-user-1', 'first question'),
      assistant('saved-answer-1', 'first answer'),
      user('saved-user-2', 'second question'),
      assistant('saved-answer-2', 'second answer')
    ]
    expect(restoreArchivedOrder(visual, archived)).toEqual([
      firstUser,
      firstAnswer,
      secondUser,
      secondAnswer
    ])
  })

  it('removes only the current provider system input from the saved display projection', () => {
    const messages = [user('old', 'same text'), user('system', 'system event')]
    expect(removePersistedSystemInput(messages, 'system event', [{ role: 'user', content: 'system event' }])).toEqual([
      user('old', 'same text')
    ])
    expect(removePersistedSystemInput(messages, 'other', [{ role: 'user', content: 'system event' }])).toBe(messages)
  })
})
