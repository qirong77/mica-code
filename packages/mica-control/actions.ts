/**
 * 受控能力（浏览器 / 终端）的 action 文档与 HTTP 请求映射。
 *
 * 两个服务都把端点目录放在 `/…/docs` 里：action id、method、path 与参数是唯一事实来源，
 * 插件工具只按这份目录把模型的 `{ action, params }` 摊成一次 HTTP 请求。内核里不再维护
 * 第二份端点表，新增端点只改服务自己的 docs。
 */

export const OWNER_HEADER = 'x-mica-owner'

export type ControlParamLocation = 'path' | 'query' | 'body' | 'header' | string

export type ControlEndpointParam = {
  name: string
  in?: ControlParamLocation
  required?: boolean
  description?: string
  type?: string
  [key: string]: unknown
}

export type ControlEndpoint = {
  id: string
  method?: string
  path: string
  summary?: string
  params?: ControlEndpointParam[]
  returns?: string
  [key: string]: unknown
}

export type ControlDocsPayload = {
  endpoints?: ControlEndpoint[]
  guide?: string
  [key: string]: unknown
}

export type ControlActionDoc = {
  action: string
  method: string
  summary: string
  params: Array<{
    name: string
    in: string
    required: boolean
    description?: string
  }>
  returns: string
}

export type ControlDocs = {
  server: string
  title: string
  usage: string
  guide: string
  actions: ControlActionDoc[]
}

export type ControlRequest = {
  method: string
  path: string
  body?: Record<string, unknown>
  headers: Record<string, string>
}

/** SSE 与元信息端点不是可执行动作：MCP/工具调用是一次性请求，接不了流。 */
const NON_ACTION_IDS = new Set(['health', 'capabilities', 'docs', 'events'])

export function isActionEndpoint(endpoint: ControlEndpoint | null | undefined): boolean {
  return Boolean(endpoint?.id) && !NON_ACTION_IDS.has(endpoint!.id) && endpoint!.method !== 'SSE'
}

/** `/browser/tabs/:id/click` → ['id']：路径里出现几次就要求几次。 */
export function pathParams(endpoint: ControlEndpoint | null | undefined): string[] {
  const names: string[] = []
  for (const match of String(endpoint?.path || '').matchAll(/:([A-Za-z0-9_]+)/g)) {
    if (!names.includes(match[1])) names.push(match[1])
  }
  return names
}

/**
 * 一个 action 对模型可见的参数列表。
 *
 * 路径占位符必须列进来：以前它只存在于 path 里，调用时缺了又会直接报错，模型只能靠猜。
 */
export function describeParams(endpoint: ControlEndpoint): ControlActionDoc['params'] {
  const fromPath = pathParams(endpoint)
  return [
    ...fromPath.map((name) => ({
      name,
      in: 'path',
      required: true,
      ...(name === 'id' ? { description: '目标 id（标签页、窗口或终端会话，看这个操作的路径）' } : {})
    })),
    ...(endpoint.params || [])
      .filter((param) => param.in !== 'header' && !fromPath.includes(param.name))
      .map((param) => ({
        name: param.name,
        in: String(param.in || 'body'),
        required: param.required === true,
        ...(param.description ? { description: param.description } : {})
      }))
  ]
}

/** 把服务返回的端点目录压成模型要读的动作文档。 */
export function buildControlDocs({
  server,
  title,
  usage = '',
  guide = '',
  endpoints = []
}: {
  server: string
  title: string
  usage?: string
  guide?: string
  endpoints?: ControlEndpoint[]
}): ControlDocs {
  return {
    server,
    title,
    usage,
    guide,
    actions: endpoints.filter(isActionEndpoint).map((endpoint) => ({
      action: endpoint.id,
      method: String(endpoint.method || 'GET'),
      summary: String(endpoint.summary || ''),
      params: describeParams(endpoint),
      returns: String(endpoint.returns || '')
    }))
  }
}

/**
 * 模型对「标签页 id」的自然写法。
 *
 * 文档里的路径参数叫 `id`，但模型更常写 `tabId` / `browserId` / `tab`。别名是稳定的
 * 同义关系，不该让模型为命名差异多花一次往返。
 */
const PATH_ID_ALIASES: Record<string, string> = {
  tabId: 'id',
  tab: 'id',
  tabid: 'id',
  browserId: 'id',
  browser: 'id',
  targetId: 'id',
  sessionId: 'id',
  terminalId: 'id'
}

function withPathId(endpoint: ControlEndpoint, params: Record<string, unknown>): Record<string, unknown> {
  if (!params || typeof params !== 'object' || params.id !== undefined) return params
  if (!pathParams(endpoint).includes('id')) return params
  // 端点自己声明了同名参数（`createTab` 的 `browserId` 是 body 里的目标窗口）时不能折叠，
  // 否则会把一个真实参数改写成路径 id。
  const declared = new Set((endpoint.params || []).map((param) => param.name))
  for (const [alias, target] of Object.entries(PATH_ID_ALIASES)) {
    if (declared.has(alias)) continue
    if (params[alias] === undefined || params[alias] === null || params[alias] === '') continue
    const folded = { ...params, [target]: params[alias] }
    delete folded[alias]
    return folded
  }
  return params
}

/** 参数名拼错时明确回绝：静默丢掉只会得到一个「什么都没发生」的成功响应。 */
export function unknownParams(
  endpoint: ControlEndpoint,
  params: Record<string, unknown> = {}
): string[] {
  if (!params || typeof params !== 'object') return []
  const known = new Set([
    ...(endpoint.params || []).map((param) => param.name),
    ...pathParams(endpoint)
  ])
  const aliases = new Set(Object.keys(PATH_ID_ALIASES))
  return Object.keys(params).filter((key) => !known.has(key) && !aliases.has(key))
}

/**
 * 按端点文档把 `params` 摊到 path / query / body / header。
 *
 * 路径参数没给就报错（`/browser/tabs/:id/click` 少了 id 会打到字面量 `:id` 上），
 * 其余参数缺省即不带——服务端本来就有默认值。
 */
export function buildControlRequest(
  endpoint: ControlEndpoint,
  params: Record<string, unknown> = {},
  { owner = '', ownerHeader = OWNER_HEADER }: { owner?: string; ownerHeader?: string } = {}
): ControlRequest {
  if (!endpoint) throw new Error('未知操作')
  const folded = withPathId(endpoint, params)
  const unknown = unknownParams(endpoint, folded)
  if (unknown.length > 0) {
    const known = [...pathParams(endpoint), ...(endpoint.params || []).map((param) => param.name)]
    throw new Error(
      `操作 ${endpoint.id} 不认识这些参数：${unknown.join('、')}；可用参数：${known.join('、') || '（无）'}`
    )
  }

  let path = String(endpoint.path || '')
  const query = new URLSearchParams()
  const body: Record<string, unknown> = {}
  const headers: Record<string, string> = {}
  let hasBody = false

  for (const param of endpoint.params || []) {
    const value = folded[param.name]
    if (value === undefined || value === null || value === '') continue
    if (param.in === 'path') {
      path = path.split(`:${param.name}`).join(encodeURIComponent(String(value)))
    } else if (param.in === 'query') {
      query.set(param.name, String(value))
    } else if (param.in === 'body') {
      body[param.name] = value
      hasBody = true
    } else if (param.in === 'header' && param.name !== ownerHeader) {
      headers[param.name] = String(value)
    }
  }

  // 路径占位符都在 path 里，不在 params 里：按 path 本身判断，顺带给出它还需要哪些参数，
  // 这样一次往返就能改对。
  for (const name of pathParams(endpoint)) {
    const value = folded[name]
    if (value === undefined || value === null || value === '') {
      const known = (endpoint.params || []).map((param) => param.name)
      throw new Error(
        `操作 ${endpoint.id} 缺路径参数 ${name}（例如 {"${name}":"tab-1"${known.length ? `,"${known[0]}":…` : ''}}）；这个操作其余可用参数：${known.join('、') || '（无）'}`
      )
    }
    path = path.split(`:${name}`).join(encodeURIComponent(String(value)))
  }

  if (owner) headers[ownerHeader] = String(owner)
  const queryString = query.toString()
  return {
    method: endpoint.method === 'SSE' ? 'GET' : endpoint.method || 'GET',
    path: queryString ? `${path}?${queryString}` : path,
    ...(hasBody ? { body } : {}),
    headers
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/**
 * 声明了等待预算的端点不能按 30 秒 socket 超时：终端 wait 最长 120 秒，
 * 要给它留出传输与序列化的余量。
 */
export function controlRequestTimeout(
  endpoint: ControlEndpoint | null | undefined,
  params: Record<string, unknown> = {}
): number {
  const declared = endpoint?.params?.some((param) => param.name === 'timeoutMs')
  const timeout = params?.timeoutMs
  return declared && typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
    ? Math.max(DEFAULT_REQUEST_TIMEOUT_MS, Math.min(2 ** 31 - 1, Math.ceil(timeout) + 5000))
    : DEFAULT_REQUEST_TIMEOUT_MS
}

