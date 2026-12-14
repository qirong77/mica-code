import { expect, it, mock } from 'bun:test'
import { startupPreview } from './startup-preview.js'

const preview = [{ role: 'assistant', text: '最近保存的消息' }]
const workspace = { activeId: 'a', nodes: [{ id: 'a', sessionId: 'first' }] }

it('手机首开按当前页签预览，复用只读恢复，深链优先', async () => {
  const invoke = mock(async () => ({ preview, other: '不得返回' }))
  const get = (key) => ({ workspace })[key]
  expect(await startupPreview({}, get, invoke)).toEqual({ sessionId: 'first', preview })
  expect(await startupPreview({ sessionId: 'linked' }, get, invoke)).toEqual({
    sessionId: 'linked',
    preview
  })
  expect(invoke.mock.calls).toEqual([
    ['chat:restore', { sessionId: 'first', preview: true }],
    ['chat:restore', { sessionId: 'linked', preview: true }]
  ])
})

it('草稿、文件视图、无效目标不请求正文，切换工作区后丢弃迟到的预览', async () => {
  const invoke = mock(async () => ({ preview }))
  expect(await startupPreview({}, () => null, invoke)).toBeNull()
  expect(
    await startupPreview({}, (key) => ({ workspace, layout: { view: 'files' } })[key], invoke)
  ).toBeNull()
  expect(await startupPreview({ sessionId: ' ' }, () => null, invoke)).toBeNull()
  expect(invoke).not.toHaveBeenCalled()
  let state = { workspace }
  const pending = startupPreview({}, (key) => state[key], invoke)
  state = { workspace: { activeId: 'b', nodes: [{ id: 'b', sessionId: 'second' }] } }
  expect(await pending).toBeNull()
})
