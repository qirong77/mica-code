import { expect, it, mock } from 'bun:test'
import { mobileNavigation, startupPreview, withStartupPreview } from './startup-preview.js'

const preview = [{ role: 'assistant', text: '最近保存的消息' }]
const workspace = { activeId: 'a', nodes: [{ id: 'a', sessionId: 'first' }] }

it('预热当前云会话时不阻塞首页，不预热任意深链', async () => {
  const read = Promise.withResolvers()
  const invoke = mock(async (_, payload) => (payload.cachedOnly ? { preview: [] } : read.promise))
  const get = (key) => ({ workspace })[key]
  const options = { cachedOnly: true, warmCurrent: true }
  expect(await startupPreview(options, get, invoke)).toBeNull()
  expect(invoke.mock.calls[1]).toEqual(['chat:restore', { sessionId: 'first', preview: true }])
  expect(await startupPreview({ ...options, sessionId: 'other' }, get, invoke)).toBeNull()
  expect(invoke).toHaveBeenCalledTimes(3)
  read.resolve({ preview })
})

it('只对同源手机顶层导航使用内存预览，未命中时不等云端历史', async () => {
  const headers = {
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': 'none',
    'user-agent': 'iPhone'
  }
  const check = (path, overrides = {}) =>
    mobileNavigation(
      { method: 'GET', headers: { ...headers, ...overrides } },
      new URL(path, 'https://example.test')
    )
  expect(check('/?session=first')).toBe(true)
  for (const path of [
    '/share',
    '/index.html',
    '/?editor=a',
    '/?remoteMachine=b',
    '/?layout=desktop',
    '/?section=plugins'
  ])
    expect(check(path)).toBe(false)
  expect(check('/', { 'sec-fetch-site': 'cross-site' })).toBe(false)
  expect(check('/', { 'sec-fetch-dest': 'iframe' })).toBe(false)
  expect(check('/', { 'sec-purpose': 'prefetch' })).toBe(false)
  const invoke = mock(async () => ({ preview: [] }))
  expect(
    await startupPreview({ cachedOnly: true }, (key) => ({ workspace })[key], invoke)
  ).toBeNull()
  expect(invoke).toHaveBeenCalledWith('chat:restore', {
    sessionId: 'first',
    preview: true,
    cachedOnly: true
  })
})

it('首页预览保持纯数据且不能闭合脚本标签', () => {
  const result = {
    sessionId: 'one',
    preview: [{ role: 'assistant', text: '</script><p>正文&$&</p>' }]
  }
  const html = withStartupPreview('<meta name="mica-preview" />', result)
  expect(html.match(/<\/script>/g)).toHaveLength(1)
  expect(JSON.parse(html.match(/>(.*)<\/script>/)[1])).toEqual(result)
})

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
