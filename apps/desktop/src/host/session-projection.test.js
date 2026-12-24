import { describe, expect, it } from 'bun:test'
import { projectSession } from './session-projection'

describe('file receipts', () => {
  const sent = { role: 'user', content: '修改', sentAt: 100 }
  const answer = { role: 'assistant', content: '完成' }
  const receipt = (toolName, text, isError = false) => ({ role: 'toolResult', toolName, isError, content: [{ type: 'text', text }] })
  const messages = [
    { role: 'user', timestamp: 100, content: '修改' },
    receipt('write_file', '写入成功: a.ts'),
    receipt('write_file', '写入成功: ignored.ts', true),
    receipt('run_shell', '写入成功: shell.ts'),
    receipt('apply_patch', 'apply_patch 成功：更新 1：移动 1：删除 1\n- update b.ts\n- move a.ts -> new name.ts\n- delete c.ts'),
    { role: 'assistant', content: [{ type: 'text', text: '完成' }] }
  ]
  const read = (conversationMessages, history = messages) => projectSession({ snapshot: { conversationMessages, messages: history } }).history
  it('按发送时刻和最终回复匹配，移动后不保留旧名', () => {
    const rows = read([sent, { role: 'notice', content: '提示' }, answer])
    expect(rows[2].recordedFiles).toEqual([
      { path: 'b.ts', action: 'update' }, { path: 'new name.ts', action: 'move' }, { path: 'c.ts', action: 'delete' }
    ])
    expect(rows[0].recordedFiles).toBeUndefined()
  })
  it('不猜测缺少数据、重复时间或文本不匹配的会话', () => {
    for (const rows of [read([sent, answer], []), read([sent, answer, sent, answer]),
      read([sent, { ...answer, content: '另一段话' }]), read([{ ...sent, sentAt: 101 }, answer])]) {
      expect(rows.some((row) => row.recordedFiles)).toBe(false)
    }
  })
})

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
