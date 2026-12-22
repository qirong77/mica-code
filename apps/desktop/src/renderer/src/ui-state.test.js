import { describe, expect, it } from 'bun:test'

/**
 * 广播回声的认领必须只在 store 的广播入口发生。
 *
 * 回归的是这个场景：`drafts` 这类键同时被多个组件读取（每个挂载中的 ChatView 一个，
 * 最多 5 个）。认领一旦散在各个组件里，就是「谁先跑到谁吃掉」——活跃实例的 effect
 * 排在最后，永远拿不到计数，于是把运行时那份滞后的广播值当成外部改动写回输入框，
 * 打字越快丢字越明显（实测 36 个字符只剩 18 个）。
 *
 * 这里直接对着 store 验证：自己的回声不会把本地值拽回去，别处来的改动照常应用。
 */

const listeners = []
const windowListeners = new Map()
let getSnapshot = async () => ({})

globalThis.window = {
  location: { pathname: '/' },
  addEventListener: (name, handler) => windowListeners.set(name, handler),
  removeEventListener: (name, handler) => {
    if (windowListeners.get(name) === handler) windowListeners.delete(name)
  },
  mica: {
    uiState: {
      get: () => getSnapshot(),
      patch: async (patch) => ({ ok: true, changed: patch }),
      onChanged: (handler) => {
        listeners.push(handler)
        return () => listeners.splice(listeners.indexOf(handler), 1)
      }
    }
  }
}

const { ensureUiState, flushUiState, setUiState, uiStateKeys } = await import('./ui-state')

function broadcast(keys) {
  for (const handler of listeners) handler({ keys })
}

describe('ui-state 回声认领', () => {
  it('首次快照无效时保留重试能力，重试只安装一组订阅', async () => {
    getSnapshot = async () => null
    await expect(ensureUiState()).rejects.toThrow('无法读取共享工作区')
    expect(listeners).toHaveLength(0)
    expect(windowListeners.has('mica:transport-resync')).toBe(false)
    getSnapshot = async () => ({})
    await ensureUiState()
    expect(listeners).toHaveLength(1)
  })

  it('按会话独立保存并同步界面状态', async () => {
    await ensureUiState()
    setUiState('panelOpen:session-a', true)
    setUiState('panelOpen:session-b', true)
    await flushUiState()
    broadcast({ 'panelOpen:session-a': null })
    expect(uiStateKeys()['panelOpen:session-a']).toBeUndefined()
    expect(uiStateKeys()['panelOpen:session-b']).toBe(true)
  })

  it('丢掉自己的回声，不让它把本地值拽回去', async () => {
    await ensureUiState()
    setUiState('drafts', { a: '1' })
    await flushUiState()

    // 本地已经继续往前打了，广播回来的还是上一步那个值
    setUiState('drafts', { a: '12' })
    broadcast({ drafts: { a: '1' } })
    expect(uiStateKeys().drafts).toEqual({ a: '12' })
  })

  it('别处来的改动照常应用', async () => {
    setUiState('drafts', { a: '12' })
    await flushUiState()

    broadcast({ drafts: { a: 'from-other-window' } })
    expect(uiStateKeys().drafts).toEqual({ a: 'from-other-window' })
  })

  it('同一条回声只吃掉一次，值相同的后续广播仍按外部改动应用', async () => {
    setUiState('drafts', { a: 'b' })
    await flushUiState()

    setUiState('drafts', { a: 'bc' })
    broadcast({ drafts: { a: 'b' } })
    expect(uiStateKeys().drafts).toEqual({ a: 'bc' })

    // 计数已被消耗：再一次同样的广播就是真的外部改动了
    broadcast({ drafts: { a: 'b' } })
    expect(uiStateKeys().drafts).toEqual({ a: 'b' })
  })

  it('分享视图的界面状态只留在本页内存里，不写回运行时', async () => {
    const calls = []
    const original = window.mica.uiState.patch
    window.mica.uiState.patch = async (patch) => {
      calls.push(patch)
      return original(patch)
    }
    window.location.pathname = '/share'
    try {
      setUiState('share-view-only', { activeId: 'shared-node' })
      await flushUiState()
      expect(calls).toEqual([])
      expect(uiStateKeys()['share-view-only']).toEqual({ activeId: 'shared-node' })
    } finally {
      window.location.pathname = '/'
      window.mica.uiState.patch = original
    }
  })
})

describe('ui-state 恢复同步', () => {
  it('读取遗漏的变化，同时保留待写值和读取期间收到的广播', async () => {
    await ensureUiState()
    let resolveSnapshot
    getSnapshot = () => new Promise((resolve) => { resolveSnapshot = resolve })
    setUiState('resync-pending', 'local')
    windowListeners.get('mica:transport-resync')()
    await Promise.resolve()
    broadcast({ 'resync-event': 'new' })
    resolveSnapshot({ 'resync-pending': 'old', 'resync-event': 'old', 'resync-other': 'remote' })
    await Promise.resolve()
    expect(uiStateKeys()['resync-pending']).toBe('local')
    expect(uiStateKeys()['resync-event']).toBe('new')
    expect(uiStateKeys()['resync-other']).toBe('remote')
    await flushUiState()
  })

  it('并发恢复只应用最后一次快照', async () => {
    const requests = []
    getSnapshot = () => new Promise((resolve) => requests.push(resolve))
    windowListeners.get('mica:transport-resync')()
    windowListeners.get('mica:transport-resync')()
    await Promise.resolve()
    requests[1]({ 'resync-order': 'new' })
    await Promise.resolve()
    requests[0]({ 'resync-order': 'old' })
    await Promise.resolve()
    expect(uiStateKeys()['resync-order']).toBe('new')
  })

  it('只校验完整应用的快照，变化、在途广播和未提交的草稿都使基线失效', async () => {
    await ensureUiState()
    const api = window.mica.uiState
    const requested = []
    const resync = async (result) => {
      api.getSnapshot = async (since) => {
        requested.push(since)
        return result()
      }
      windowListeners.get('mica:transport-resync')()
      await Promise.resolve()
      await Promise.resolve()
    }
    try {
      await resync(() => ({ version: 'v1', keys: { a: 1 } }))
      const first = uiStateKeys()
      await resync(() => ({ version: 'v1', unchanged: true }))
      expect(uiStateKeys()).toBe(first)
      await resync(() => ({ version: 'v2', keys: { a: 2 } }))
      expect(uiStateKeys().a).toBe(2)
      await resync(() => {
        broadcast({ a: 3 })
        return { version: 'v3', keys: { a: 2, b: 1 } }
      })
      expect(uiStateKeys()).toEqual({ a: 3, b: 1 })
      await resync(() => ({ version: 'v4', keys: { a: 3 } }))
      setUiState('drafts', { local: '未提交' })
      await resync(() => ({ version: 'v5', keys: { a: 4 } }))
      expect(uiStateKeys().drafts).toEqual({ local: '未提交' })
      await flushUiState()
      await resync(() => ({ version: 'v6', keys: { a: 5 } }))
      expect(requested).toEqual([undefined, 'v1', 'v1', 'v2', undefined, undefined, undefined])
      expect(uiStateKeys()).toEqual({ a: 5 })
    } finally {
      delete api.getSnapshot
    }
  })
})
