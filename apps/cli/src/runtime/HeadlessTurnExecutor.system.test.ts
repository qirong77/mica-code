import { describe, expect, it } from 'vitest'
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js'
import type { RuntimeInput } from '@packages/mica-runtime/index.js'
import { removeSystemInputMessage } from './HeadlessTurnExecutor.js'

describe('system runtime input persistence', () => {
  it('does not expose the current system input as a user transcript row', () => {
    const messages: MicaUiConversationMessage[] = [
      { role: 'user', content: 'old prompt' },
      { role: 'user', content: '这是一条系统事件，不是用户发言。后台有新动态' }
    ]
    const result = removeSystemInputMessage(
      messages,
      {
        id: 'system-input',
        source: 'system',
        text: messages[1].content as string,
        createdAt: 1
      } satisfies RuntimeInput,
      [{ role: 'user', content: messages[1].content }]
    )
    expect(result).toEqual([messages[0]])
  })
})
