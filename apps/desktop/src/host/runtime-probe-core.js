/**
 * 「这个地址上是不是一台 Mica Code 运行时」的探活（纯逻辑，不依赖 electron，便于单测）。
 *
 * 页面自己判断不了：`fetch('http://other:8787/api/health')` 受 CORS 限制读不到结果，所以
 * 探活由运行时代劳。地址规范化不在本地重写一份，直接用 `@packages/mica-web-shared` 的
 * `normalizeRuntimeAddress`——插件、桌面端切换地址与这里必须对「`192.168.1.5` 补哪个端口」
 * 给出同一个答案。
 */

import { normalizeRuntimeAddress } from '@packages/mica-web-shared/index.js'
import { micaFetch } from '@packages/mica-common/networkProxy.js'

export const PROBE_TIMEOUT_MS = 2000

function probeError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return '连接超时：确认那台机器开着 Mica、地址和网络都可达，端口没被防火墙拦住'
  }
  return '无法连接该地址：可能不在同一网络，或对方没在运行'
}

/** 探活：这个地址上是不是一台 Mica Code 运行时 */
export async function probeRuntime(input, timeoutMs = PROBE_TIMEOUT_MS) {
  const url = normalizeRuntimeAddress(input)
  if (!url) return { ok: false, error: '地址格式不正确' }
  try {
    const response = await micaFetch(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return { ok: false, error: `目标地址返回 HTTP ${response.status}` }
    const body = await response.json()
    if (body?.app !== 'mica-code-app') return { ok: false, error: '目标地址不是 Mica Code 运行时' }
    return {
      ok: true,
      kind: 'runtime',
      url,
      port: Number.isInteger(body.port) ? body.port : null,
      // 'off' 表示对方没开「局域网/公网可访问」：连过去只会拿到 404，
      // 所以由调用方决定先提示，而不是替用户打开一个打不开的窗口。
      access: body.access === 'password' ? 'password' : body.access === 'off' ? 'off' : null
    }
  } catch (error) {
    return { ok: false, error: probeError(error) }
  }
}
