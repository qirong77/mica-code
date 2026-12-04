import { describe, expect, it } from 'bun:test'
import { filterCurrentThinking } from './chat-thinking'

describe('filterCurrentThinking', () => {
  it('keeps only reasoning recorded for the current provider endpoint and protocol', () => {
    const history = [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        kind: 'reasoning',
        text: 'current',
        providerId: 'p',
        protocol: 'openai_responses',
        apiBase: 'https://old'
      }
    ]

    expect(
      filterCurrentThinking(history, {
        id: 'p',
        protocol: 'openai_responses',
        api_base: 'https://old'
      })
    ).toEqual(history)
    expect(
      filterCurrentThinking(history, {
        id: 'p',
        protocol: 'openai_responses',
        api_base: 'https://new'
      })
    ).toEqual([history[0]])
    expect(filterCurrentThinking(history, null)).toBe(history)
  })
})
