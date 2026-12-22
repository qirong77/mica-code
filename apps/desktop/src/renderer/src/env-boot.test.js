import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { AccessDeniedError, ensureMicaApi, startupUiStateApi } from './transport.js'
import { readWithDeadline } from './read-deadline.js'

const source = readFileSync(new URL('../public/runtime-boot-v5.js', import.meta.url), 'utf8')
const originalFetch = globalThis.fetch
const sharedSnapshot = { workspace: { activeId: 'demo' } }
const envResponse = (platform = 'test') => ({ ok: true, json: async () => ({ platform }) })
const uiStateResponse = () => ({
  ok: true,
  json: async () => ({ ok: true, result: { version: 'demo-v1', keys: sharedSnapshot } })
})

function setup({
  pathname = '/',
  search = '',
  protocol = 'https:',
  envFetch = async () => envResponse()
} = {}) {
  const location = { pathname, search, protocol }
  globalThis.window = { location, addEventListener: vi.fn() }
  globalThis.document = { addEventListener: vi.fn(), hidden: false }
  globalThis.EventSource = class {}
  globalThis.fetch = vi.fn((url) =>
    url === '/api/env' ? envFetch() : Promise.resolve(uiStateResponse())
  )
  return () =>
    runInNewContext(source, {
      window,
      location,
      fetch: globalThis.fetch,
      URLSearchParams,
      Promise,
      AbortController
    })
}

afterEach(() => {
  delete globalThis.window
  delete globalThis.document
  delete globalThis.EventSource
  globalThis.fetch = originalFetch
})

describe('并行请求运行时环境与共享界面状态', () => {
  for (const [pathname, search, prefetchesUiState] of [
    ['/', '', true],
    ['/share', '', false],
    ['/share', '?session=1', false],
    ['/', '?pluginLauncher=x', true]
  ]) {
    it(
      prefetchesUiState
        ? `复用 ${pathname}${search} 的两条提前请求`
        : `分享页 ${pathname}${search} 不提前请求共享界面状态`,
      async () => {
        const boot = setup({ pathname, search })
        boot()
        expect(fetch).toHaveBeenCalledTimes(prefetchesUiState ? 2 : 1)
        expect(fetch).toHaveBeenCalledWith(
          '/api/env',
          expect.objectContaining({ cache: 'no-store' })
        )
        if (prefetchesUiState) {
          expect(fetch).toHaveBeenCalledWith(
            '/api/invoke',
            expect.objectContaining({
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{"channel":"ui-state:get","payload":{"versioned":true}}'
            })
          )
          expect(await startupUiStateApi().get()).toEqual(sharedSnapshot)
        }
        const api = await ensureMicaApi()
        expect(api.platform).toBe('test')
        expect(api.shareView).toBe(pathname === '/share')
        expect(fetch).toHaveBeenCalledTimes(prefetchesUiState ? 2 : 1)
      }
    )
  }

  it('手机只发送标签页中的缓存版本，禁用存储时仍读取完整工作区', () => {
    const id = 'a'.repeat(36)
    for (const [pathname, search, allowed] of [
      ['/', '?layout=mobile', true],
      ['/', '?layout=desktop', false],
      ['/', '?layout=mobile&editor=file', false]
    ]) {
      const boot = setup({ pathname, search })
      window.crypto = globalThis.crypto
      window.sessionStorage = { getItem: (key) => (key === 'mica.workspace.id' ? id : 'private') }
      boot()
      const { payload } = JSON.parse(fetch.mock.calls[1][1].body)
      expect(payload.workspaceCache).toBe(allowed ? id : undefined)
    }
    // 分享视图不提前请求界面状态，也就不会带缓存版本。
    const shareBoot = setup({ pathname: '/share', search: '?layout=mobile' })
    window.crypto = globalThis.crypto
    window.sessionStorage = { getItem: (key) => (key === 'mica.workspace.id' ? id : 'private') }
    shareBoot()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/env', expect.objectContaining({ cache: 'no-store' }))
    const boot = setup({ search: '?layout=mobile' })
    window.crypto = globalThis.crypto
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('disabled')
      }
    })
    boot()
    expect(JSON.parse(fetch.mock.calls[1][1].body).payload).toEqual({ versioned: true })
  })

  it('file 页面及已有桌面接口不提前请求', () => {
    let boot = setup({ protocol: 'file:' })
    boot()
    expect(fetch).not.toHaveBeenCalled()
    boot = setup()
    const uiState = { existing: true }
    window.mica = { uiState }
    boot()
    expect(startupUiStateApi()).toBe(uiState)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('主模块先启动时并行请求，迟到的脚本不重复请求', async () => {
    let resolveEnv
    const boot = setup({
      envFetch: () =>
        new Promise((resolve) => {
          resolveEnv = resolve
        })
    })
    const uiState = startupUiStateApi().get()
    const api = ensureMicaApi()
    boot()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await uiState).toEqual(sharedSnapshot)
    resolveEnv(envResponse('pending'))
    expect((await api).platform).toBe('pending')
  })

  it('主模块复用在途请求；SSE 恢复不再次消费初始响应', async () => {
    let resolveEnv
    const boot = setup({
      envFetch: () =>
        new Promise((resolve) => {
          resolveEnv = resolve
        })
    })
    boot()
    const uiState = startupUiStateApi()
    const api = ensureMicaApi()
    expect(await uiState.get()).toEqual(sharedSnapshot)
    expect(fetch).toHaveBeenCalledTimes(2)
    resolveEnv(envResponse('pending'))
    expect((await api).platform).toBe('pending')
    expect(await uiState.get()).toEqual(sharedSnapshot)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('保留 403 错误以及失败后重试行为', async () => {
    const envFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 403, ok: false })
      .mockResolvedValueOnce(envResponse('retry'))
    setup({ envFetch })()
    await expect(ensureMicaApi()).rejects.toBeInstanceOf(AccessDeniedError)
    expect((await ensureMicaApi()).platform).toBe('retry')
    expect(envFetch).toHaveBeenCalledTimes(2)
  })

  it('仅在带版本的补读中提交 since，正文恢复与会话索引使用不同优先级', async () => {
    setup()()
    const state = startupUiStateApi()
    const snapshot = await state.getSnapshot()
    expect(snapshot).toEqual({ version: 'demo-v1', keys: sharedSnapshot })
    const api = await ensureMicaApi()
    await state.getSnapshot(snapshot.version)
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
      channel: 'ui-state:get',
      payload: { versioned: true, since: 'demo-v1' }
    })
    await api.chat.restore({ id: 'node', sessionId: 'session' })
    await api.stats.listSessions({ cachedOnly: true })
    expect(fetch.mock.calls[3][1].priority).toBe('high')
    expect(fetch.mock.calls[4][1].priority).toBe('low')
  })

  it('跨机器中继的提前请求与后续补读都只请求普通键值表', async () => {
    const boot = setup({ search: '?remoteMachine=other' })
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, result: sharedSnapshot })
    }))
    boot()
    const state = startupUiStateApi()
    expect(await state.getSnapshot()).toEqual({ keys: sharedSnapshot })
    expect(await state.getSnapshot()).toEqual({ keys: sharedSnapshot })
    expect(fetch.mock.calls[1][0]).toBe('/remote-runtime/other/api/invoke')
    for (const index of [1, 2]) {
      expect(JSON.parse(fetch.mock.calls[index][1].body)).toEqual({ channel: 'ui-state:get' })
    }
  })

  it('提前请求遇到 502 时只重读失败的启动资源', async () => {
    const envFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 502, ok: false })
      .mockResolvedValueOnce(envResponse())
    setup({ envFetch })()
    const [api, workspace] = await Promise.all([ensureMicaApi(), startupUiStateApi().get()])
    expect(api.platform).toBe('test')
    expect(workspace).toEqual(sharedSnapshot)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('登录跳转不作为瞬态故障自动重试', async () => {
    const envFetch = vi
      .fn()
      .mockResolvedValue({
        redirected: true,
        headers: new Headers({ 'content-type': 'text/html' })
      })
    setup({ envFetch })()
    await expect(ensureMicaApi()).rejects.toMatchObject({ status: 401 })
    expect(envFetch).toHaveBeenCalledTimes(1)
  })

  it('收到响应头后正文停住仍会超时，切换会话时也能取消读取', async () => {
    const stalled = (signal) =>
      new Response(
        new ReadableStream({
          start(body) {
            signal.addEventListener('abort', () =>
              body.error(new DOMException('aborted', 'AbortError'))
            )
          }
        })
      ).json()
    await expect(readWithDeadline(stalled, { timeoutMs: 10 })).rejects.toMatchObject({
      name: 'TimeoutError'
    })
    await expect(
      readWithDeadline(() => new Promise(() => {}), { timeoutMs: 10 })
    ).rejects.toMatchObject({ name: 'TimeoutError' })
    const controller = new AbortController()
    const pending = readWithDeadline(stalled, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('共享状态写入遇到 502 时只提交一次', async () => {
    setup()()
    const api = await ensureMicaApi()
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 502 }))
    await expect(api.uiState.patch({ example: true })).rejects.toMatchObject({ status: 502 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('保留网络、JSON 解析错误和同步请求异常', async () => {
    const networkError = new Error('network failed')
    setup({
      envFetch: async () => {
        throw networkError
      }
    })()
    await expect(ensureMicaApi()).rejects.toBe(networkError)
    const jsonError = new Error('invalid JSON')
    setup({
      envFetch: async () => ({
        ok: true,
        json: async () => {
          throw jsonError
        }
      })
    })()
    await expect(ensureMicaApi()).rejects.toBe(jsonError)
    const syncError = new Error('fetch unavailable')
    setup({
      envFetch: () => {
        throw syncError
      }
    })()
    await expect(ensureMicaApi()).rejects.toBe(syncError)
    setup({ envFetch: async () => ({ status: 500, ok: false }) })()
    await expect(ensureMicaApi()).rejects.toThrow('无法连接 Mica Code 服务端')
  })
})
