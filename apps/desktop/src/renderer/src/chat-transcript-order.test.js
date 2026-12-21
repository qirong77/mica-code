import { describe, expect, it } from 'bun:test'
import { historyBeforeRunReplay } from './ChatView'
import { bindTranscriptTurn, insertTranscriptRow, removePersistedSystemInput } from './chat-transcript-order'

const user = (id, text) => ({ id, kind: 'message', role: 'user', text, done: true })
const assistant = (id, text) => ({ id, kind: 'message', role: 'assistant', text, done: true })

describe('transcript causal ordering', () => {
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

  it('keeps a queued steer in place when it is activated', () => {
    const messages = [
      user('prompt', 'prompt'),
      { ...assistant('answer', 'partial'), turnId: 'turn' },
      { ...user('steer', 'continue'), queued: true, turnId: 'turn' },
      user('later', 'later')
    ]
    const next = insertTranscriptRow(
      messages,
      { id: 'continued', kind: 'message', role: 'assistant', text: 'continued' },
      { turnId: 'turn' }
    )
    expect(next.map((row) => row.text)).toEqual(['prompt', 'partial', 'continue', 'continued', 'later'])
  })

  it('removes only the current provider system input from the saved display projection', () => {
    const messages = [user('old', 'same text'), user('system', 'system event')]
    expect(removePersistedSystemInput(messages, 'system event', [{ role: 'user', content: 'system event' }])).toEqual([
      user('old', 'same text')
    ])
    expect(removePersistedSystemInput(messages, 'other', [{ role: 'user', content: 'system event' }])).toBe(messages)
  })
})
