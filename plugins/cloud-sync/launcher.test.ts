import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import createLauncher from './launcher.js'
import manifest from './plugin.json'

it('registers the local device and lists peers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-device-registry-'))
  const base = 'https://relay.test/api'
  const password = 'device-registry-password'
  vi.stubEnv('MICA_HOME', home)
  const settings = { get: () => ({ serverUrl: base, password, machineName: '家里', syncEnabled: 'false' }) }
  const tasks = new Map()
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = url.slice(base.length).split('?')[0]
    calls.push(`${init.method || 'GET'} ${path}`)
    if (path === '/health') return Response.json({ ok: true, auth: 'password', service: 'combined', fileSync: 'sealed-v3' })
    if (path === '/v1/status') return Response.json({ ok: true })
    if (path === '/v1/remote/devices' && init.method === 'POST') {
      const body = JSON.parse(String(init.body))
      return Response.json({ device: { deviceId: body.machineId } })
    }
    if (path === '/v1/remote/devices') return Response.json({ devices: [{ deviceId: 'peer', name: '公司电脑', online: true, platform: 'darwin' }] })
    if (path === '/v1/remote/devices/local' && init.method === 'DELETE') return Response.json({ ok: true })
    throw new Error(`unexpected request: ${path}`)
  })
  const launcher = createLauncher({
    pluginId: manifest.id,
    settings,
    dataDirectory: join(home, 'plugin-data', manifest.id),
    writeData: vi.fn(),
    health: { read: vi.fn(), report: vi.fn(), clear: vi.fn() },
    background: { register(task: any) {
      tasks.set(task.id, task)
      return { dispose: () => tasks.delete(task.id) }
    } }
  })
  try {
    const result = await launcher.request('devices')
    expect(result).toMatchObject({ devices: [{ deviceId: 'peer', name: '公司电脑' }], error: '' })
    expect(calls).toContain('POST /v1/remote/devices')
    expect(calls).toContain('GET /v1/remote/devices')
    await launcher.dispose()
    expect(calls.some((call) => /^DELETE \/v1\/remote\/devices\//.test(call))).toBe(true)
  } finally {
    await launcher.dispose()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})
