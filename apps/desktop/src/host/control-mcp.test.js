import { describe, expect, it } from 'bun:test'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { BROWSER_ENDPOINTS as browserCatalog } from '../main/browser/browser-docs.js'
import {
  CONTROL_TOOL_NAME,
  buildActionRequest,
  buildControlDocs,
  createControlMcpHandler,
  callControlService,
  controlRequestTimeout,
  unknownParams
} from './control-mcp.js'

const BROWSER_ENDPOINTS = [
  {
    id: 'health',
    method: 'GET',
    path: '/browser/health',
    summary: '服务探活',
    params: [],
    returns: '{ ok }'
  },
  {
    id: 'listBrowsers',
    method: 'GET',
    path: '/browser/browsers',
    summary: '列出窗口',
    params: [],
    returns: '{ browsers }'
  },
  {
    id: 'navigate',
    method: 'POST',
    path: '/browser/tabs/:id/navigate',
    summary: '导航',
    params: [
      { name: 'id', in: 'path', required: true, description: '标签页' },
      { name: 'url', in: 'body', required: false, description: '目标地址' },
      { name: 'action', in: 'body', required: false, description: 'back / forward' },
      { name: 'x-mica-owner', in: 'header', required: false, description: '归属' }
    ],
    returns: '{ tab }'
  },
  {
    id: 'waitFor',
    method: 'POST',
    path: '/browser/tabs/:id/wait',
    summary: '等待条件',
    params: [
      { name: 'id', in: 'path', required: true, description: '标签页' },
      { name: 'timeoutMs', in: 'query', required: false, description: '超时' }
    ],
    returns: '{ tab }'
  },
  {
    id: 'events',
    method: 'SSE',
    path: '/browser/events',
    summary: '推送',
    params: [],
    returns: 'text/event-stream'
  }
]

it('extends only declared long-wait budgets, keeping the original 30s floor', () => {
  const endpoint = { params: [{ name: 'timeoutMs' }] }
  expect(controlRequestTimeout(endpoint, { timeoutMs: 120000 })).toBe(125000)
  expect(controlRequestTimeout(endpoint, { timeoutMs: 500 })).toBe(30000)
  expect(controlRequestTimeout(endpoint, { timeoutMs: Infinity })).toBe(30000)
  expect(controlRequestTimeout({}, { timeoutMs: 120000 })).toBe(30000)
})

it.each(['abort', 'timeout'])('settles a waiting socket request on %s', async (reason) => {
  // macOS Unix socket addresses have a short path limit; keep the fixture name small.
  const dir = mkdtempSync(join(tmpdir(), 'mc-ab-'))
  const path = join(dir, 's.sock')
  let arrived
  const received = new Promise((resolve) => {
    arrived = resolve
  })
  const service = createServer(() => {
    arrived()
  })
  const sockets = new Set()
  service.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => service.listen(path, resolve))
  try {
    const controller = new AbortController()
    const waiting = callControlService(
      path,
      { method: 'GET', path: '/wait' },
      { signal: controller.signal, timeoutMs: reason === 'abort' ? 125000 : 20 }
    )
    const settled = waiting.then(
      () => null,
      (error) => error
    )
    await Promise.race([
      received,
      settled.then((error) => {
        if (error) throw error
      })
    ])
    if (reason === 'abort') controller.abort()
    const error = await settled
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe(reason === 'abort' ? 'AbortError' : 'TimeoutError')
  } finally {
    for (const socket of sockets) socket.destroy()
    service.closeAllConnections()
    await new Promise((resolve) => service.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('buildControlDocs', () => {
  const docs = buildControlDocs({
    server: 'mica-browser',
    title: '受控浏览器',
    usage: '驱动浏览器',
    guide: '先 listBrowsers',
    endpoints: BROWSER_ENDPOINTS
  })

  it('leaves out meta endpoints and streams', () => {
    expect(docs.actions.map((item) => item.action)).toEqual(['listBrowsers', 'navigate', 'waitFor'])
  })

  it('keeps the params an agent has to fill in but drops the owner header', () => {
    const navigate = docs.actions.find((item) => item.action === 'navigate')
    expect(navigate.params.map((param) => param.name)).toEqual(['id', 'url', 'action'])
    expect(navigate.params[0]).toMatchObject({ name: 'id', in: 'path', required: true })
  })

  it('carries the guide and usage so a no-action call is self-contained', () => {
    expect(docs.server).toBe('mica-browser')
    expect(docs.usage).toBe('驱动浏览器')
    expect(docs.guide).toBe('先 listBrowsers')
  })
})

describe('buildActionRequest', () => {
  const navigate = BROWSER_ENDPOINTS.find((item) => item.id === 'navigate')
  const waitFor = BROWSER_ENDPOINTS.find((item) => item.id === 'waitFor')

  it('forwards opt-in incognito from the real browser catalog without adding it by default', () => {
    for (const action of ['createBrowser', 'createTab']) {
      const endpoint = browserCatalog.find((item) => item.id === action)
      expect(buildActionRequest(endpoint, { incognito: true }).body).toEqual({ incognito: true })
      expect(buildActionRequest(endpoint, { incognito: false }).body).toEqual({ incognito: false })
      expect(buildActionRequest(endpoint, {}).body).toBeUndefined()
    }
  })

  it('keeps the direct HTTP screenshot request default unchanged', () => {
    const screenshot = browserCatalog.find((item) => item.id === 'screenshot')
    expect(buildActionRequest(screenshot, { id: 'tab-1' }).path).toBe(
      '/browser/tabs/tab-1/screenshot'
    )
    expect(buildActionRequest(screenshot, { id: 'tab-1', raw: false }).path).toBe(
      '/browser/tabs/tab-1/screenshot?raw=false'
    )
  })

  it('splits params into path, query and body and injects the owner header', () => {
    const request = buildActionRequest(
      navigate,
      { id: 'tab-1', url: 'https://example.com' },
      { owner: 'sess-1' }
    )
    expect(request).toEqual({
      method: 'POST',
      path: '/browser/tabs/tab-1/navigate',
      body: { url: 'https://example.com' },
      headers: { 'x-mica-owner': 'sess-1' }
    })
  })

  it('puts query params on the url and keeps only the declared body keys', () => {
    const request = buildActionRequest(waitFor, { id: 'tab-1', timeoutMs: 5000 }, { owner: '' })
    expect(request.path).toBe('/browser/tabs/tab-1/wait?timeoutMs=5000')
    expect(request.body).toBeUndefined()
    expect(request.headers).toEqual({})
  })

  // 拼错的参数名静默丢掉会得到「什么都没发生」的成功响应，比报错更难排查
  it('rejects unknown params and names the ones it knows', () => {
    expect(unknownParams(navigate, { id: 'tab-1', selecter: 'a' })).toEqual(['selecter'])
    expect(() => buildActionRequest(navigate, { id: 'tab-1', selecter: 'a' })).toThrow(
      /不认识这些参数：selecter/
    )
  })

  it('refuses a missing required path param instead of hitting the literal :id', () => {
    expect(() => buildActionRequest(navigate, { url: 'https://example.com' })).toThrow(
      /缺路径参数 id/
    )
    // 报错里要直接给可照抄的形状，模型一次往返就能改对
    expect(() => buildActionRequest(navigate, { url: 'https://example.com' })).toThrow(
      /"id":"tab-1"/
    )
  })

  // 文档里的路径参数叫 id，模型更常写 tabId / browserId：真实轨迹里这类不匹配 60+ 次
  it('accepts the natural names for the tab id', () => {
    for (const params of [{ tabId: 'tab-1' }, { tab: 'tab-1' }, { browserId: 'tab-1' }]) {
      expect(buildActionRequest(navigate, params).path).toBe('/browser/tabs/tab-1/navigate')
      expect(unknownParams(navigate, params)).toEqual([])
    }
    // 显式给 id 时不会被别名覆盖
    expect(buildActionRequest(navigate, { id: 'tab-1', tabId: 'tab-2' }).path).toBe(
      '/browser/tabs/tab-1/navigate'
    )
  })

  it('keeps a real browserId param when the endpoint declares one', () => {
    // createTab 的 browserId 是 body 里的目标窗口，不是路径 id
    const createTab = {
      id: 'createTab',
      method: 'POST',
      path: '/browser/tabs',
      params: [{ name: 'browserId', in: 'body' }]
    }
    expect(buildActionRequest(createTab, { browserId: 'brw-1' }).body).toEqual({
      browserId: 'brw-1'
    })
  })

  it('lists the path param in the action docs so the model knows it is required', () => {
    const docs = buildControlDocs({ server: 's', title: 't', endpoints: [navigate] })
    expect(docs.actions[0].params).toContainEqual(
      expect.objectContaining({ name: 'id', in: 'path', required: true })
    )
  })

  it('encodes path params', () => {
    const request = buildActionRequest(navigate, { id: 'a/b c' })
    expect(request.path).toBe('/browser/tabs/a%2Fb%20c/navigate')
  })
})

describe('createControlMcpHandler over streamable http', () => {
  async function startRuntime({
    endpoints = BROWSER_ENDPOINTS,
    socketPath = '/nonexistent.sock',
    kind = 'mica-browser'
  } = {}) {
    const handler = createControlMcpHandler({
      kind,
      title: '受控浏览器',
      usage: '驱动浏览器',
      socketPath,
      label: '受控浏览器服务',
      loadCatalog: async () => ({ endpoints, guide: '先 listBrowsers' })
    })
    const server = createServer((req, res) => {
      if (req.url === '/mcp/browser') return void handler(req, res)
      res.writeHead(404).end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    return { url: `http://127.0.0.1:${port}/mcp/browser`, close: () => server.close() }
  }

  async function connect(url, headers = {}) {
    const client = new Client({ name: 'test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers }
    })
    await client.connect(transport)
    return client
  }

  it('exposes exactly one tool with a description that explains the two modes', async () => {
    const runtime = await startRuntime()
    const client = await connect(runtime.url)
    try {
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(1)
      expect(tools[0].name).toBe(CONTROL_TOOL_NAME)
      expect(tools[0].description).toContain('不带 action')
      expect(tools[0].description).toContain('浏览器任务首选')
      expect(tools[0].description).toContain('不要调用 Chrome/Playwright/其他浏览器 MCP')
      expect(tools[0].inputSchema.properties.action).toBeDefined()
    } finally {
      await client.close()
      runtime.close()
    }
  })

  it('returns the doc list when called without an action', async () => {
    const runtime = await startRuntime()
    const client = await connect(runtime.url)
    try {
      const result = await client.callTool({ name: CONTROL_TOOL_NAME, arguments: {} })
      const payload = JSON.parse(result.content[0].text)
      expect(payload.server).toBe('mica-browser')
      expect(payload.guide).toBe('先 listBrowsers')
      expect(payload.actions.map((item) => item.action)).toContain('listBrowsers')
    } finally {
      await client.close()
      runtime.close()
    }
  })

  it('reports an unknown action instead of silently doing nothing', async () => {
    const runtime = await startRuntime()
    const client = await connect(runtime.url)
    try {
      const result = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'nope' }
      })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('未知操作 nope')
    } finally {
      await client.close()
      runtime.close()
    }
  })

  // 模型常把 keys 写成 press、把 navigate 写成 goto：报错要直接给出合法名，
  // 否则它只能靠猜再失败一次。
  it('suggests the closest legal action when the name is only slightly off', async () => {
    const runtime = await startRuntime()
    const client = await connect(runtime.url)
    try {
      const result = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'navgate' }
      })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('最接近的合法操作')
      expect(result.content[0].text).toContain('navigate')
    } finally {
      await client.close()
      runtime.close()
    }
  })

  // owner 决定窗口/终端挂到哪条会话上，MCP 这一层必须把它原样带到主进程服务
  it('forwards the caller owner header to the control service', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mica-mcp-'))
    const socketPath = join(dir, 'svc.sock')
    const seen = []
    const service = createServer((req, res) => {
      seen.push({ url: req.url, owner: req.headers['x-mica-owner'] || '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, browsers: [] }))
    })
    await new Promise((resolve) => service.listen(socketPath, resolve))

    const runtime = await startRuntime({ socketPath })
    const client = await connect(runtime.url, { 'x-mica-owner': 'sess-1' })
    try {
      const result = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'navigate', params: { id: 'tab-1', url: 'https://example.com' } }
      })
      expect(result.isError).toBeUndefined()
      expect(seen).toHaveLength(1)
      expect(seen[0]).toEqual({
        url: '/browser/tabs/tab-1/navigate',
        owner: 'sess-1'
      })
    } finally {
      await client.close()
      runtime.close()
      service.close()
    }
  })

  it('rejects browser actions without a session owner', async () => {
    const runtime = await startRuntime()
    const client = await connect(runtime.url)
    try {
      const result = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'listBrowsers' }
      })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('缺少会话归属')
    } finally {
      await client.close()
      runtime.close()
    }
  })

  it('returns screenshots as MCP images by default and honors an explicit raw=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mica-mcp-shot-'))
    const socketPath = join(dir, 'svc.sock')
    const data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dWQAAAAASUVORK5CYII='
    const png = Buffer.from(data, 'base64')
    const seen = []
    const service = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost')
      seen.push({
        path: url.pathname,
        raw: url.searchParams.get('raw'),
        owner: req.headers['x-mica-owner']
      })
      if (url.searchParams.get('raw') === 'true') {
        res.writeHead(200, { 'content-type': 'image/png' })
        return res.end(png)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ ok: true, dataUrl: `data:image/png;base64,${data}`, bytes: png.length })
      )
    })
    await new Promise((resolve) => service.listen(socketPath, resolve))
    const runtime = await startRuntime({ endpoints: browserCatalog, socketPath })
    const client = await connect(runtime.url, { 'x-mica-owner': 'sess-shot' })
    try {
      const image = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'screenshot', params: { id: 'tab-1' } }
      })
      expect(image.isError).toBeUndefined()
      expect(image.content).toEqual([{ type: 'image', mimeType: 'image/png', data }])

      const json = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'screenshot', params: { id: 'tab-1', raw: false } }
      })
      expect(json.isError).toBeUndefined()
      expect(json.content[0].type).toBe('text')
      expect(JSON.parse(json.content[0].text)).toEqual({
        ok: true,
        dataUrl: `data:image/png;base64,${data}`,
        bytes: png.length
      })
      expect(seen).toEqual([
        { path: '/browser/tabs/tab-1/screenshot', raw: 'true', owner: 'sess-shot' },
        { path: '/browser/tabs/tab-1/screenshot', raw: 'false', owner: 'sess-shot' }
      ])
    } finally {
      await client.close()
      runtime.close()
      await new Promise((resolve) => service.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not add a browser screenshot default to other MCP kinds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mica-mcp-kind-'))
    const socketPath = join(dir, 'svc.sock')
    const seen = []
    const service = createServer((req, res) => {
      seen.push(req.url)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((resolve) => service.listen(socketPath, resolve))
    const runtime = await startRuntime({
      endpoints: browserCatalog,
      socketPath,
      kind: 'mica-terminal'
    })
    const client = await connect(runtime.url)
    try {
      const result = await client.callTool({
        name: CONTROL_TOOL_NAME,
        arguments: { action: 'screenshot', params: { id: 'tab-1' } }
      })
      expect(result.isError).toBeUndefined()
      expect(seen).toEqual(['/browser/tabs/tab-1/screenshot'])
    } finally {
      await client.close()
      runtime.close()
      await new Promise((resolve) => service.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
