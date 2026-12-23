import { describe, expect, it } from 'bun:test'
import { projectSession } from './session-projection'

describe('projectSession notices', () => {
  it('projects a notice title into history and omits it when absent or blank', () => {
    const { history } = projectSession({
      snapshot: {
        providerId: 'openai',
        model: 'test-model',
        role: 'default',
        messageFormat: 'pi-ai-v1',
        messages: [],
        conversationMessages: [
          {
            role: 'notice',
            content: '完整摘要',
            displayContent: '短摘要…',
            title: '摘要标题',
            variant: 'digest',
            status: 'info'
          },
          { role: 'notice', content: '普通提示', command: '/note' },
          { role: 'notice', content: '空白标题', title: '   ' }
        ],
        usageHistory: []
      }
    })

    expect(history[0]).toMatchObject({
      role: 'notice',
      text: '短摘要…',
      fullText: '完整摘要',
      title: '摘要标题',
      variant: 'digest',
      status: 'info'
    })
    expect(history[1]).toMatchObject({ role: 'notice', text: '普通提示', command: '/note' })
    expect(history[1]).not.toHaveProperty('title')
    expect(history[2]).not.toHaveProperty('title')
  })
})
