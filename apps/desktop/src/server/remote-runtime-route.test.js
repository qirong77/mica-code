import { afterEach, describe, expect, test, vi } from 'bun:test'
import { createServer } from 'node:http'
import {
  createRemoteRuntimeRoute,
  matchRemoteRuntimePath
} from './remote-runtime-route.js'

const running = new Set()

afterEach(async () => {
  await Promise.all(
    [...running].map(
      (server) =>
        new Promise((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        })
    )
  )
  running.clear()
  vi.restoreAllMocks()
})

test('parses only explicit remote runtime paths', () => {
  expect(matchRemoteRuntimePath('/remote-runtime/machine-b/api/invoke')).toEqual({
    machineId: 'machine-b',
    target: '/api/invoke'
  })
  expect(matchRemoteRuntimePath('/remote-runtime/machine-b')).toBeNull()
  expect(matchRemoteRuntimePath('/api/invoke')).toBeNull()
})

test('relays normal API requests without a runtime address', async () => {
  const submitted = []
  const relay = {
    enabled: true,
    submit: vi.fn(async (machineId, request) => {
      submitted.push({ machineId, request })
      return 'request-1'
    }),
    response: vi.fn(async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"ok":true,"result":"remote"}').toString('base64')
    })),
    cancel: vi.fn(async () => {})
  }
  const route = createRemoteRuntimeRoute({ relay })
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    void route(req, res, url.pathname, url)
  })
  running.add(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const response = await fetch(
    `http://127.0.0.1:${port}/remote-runtime/machine-b/api/invoke?priority=high`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', priority: 'high' },
      body: '{"channel":"chat:models"}'
    }
  )

  expect(await response.text()).toBe('{"ok":true,"result":"remote"}')
  expect(submitted).toEqual([
    {
      machineId: 'machine-b',
      request: expect.objectContaining({
        method: 'POST',
        target: '/api/invoke?priority=high',
        body: Buffer.from('{"channel":"chat:models"}').toString('base64'),
        stream: false
      })
    }
  ])
  expect(relay.cancel).not.toHaveBeenCalled()
})

test('reports an offline machine instead of falling back to A', async () => {
  const relay = {
    enabled: true,
    submit: vi.fn(async () => {
      throw Object.assign(new Error('Machine runtime is offline'), {
        status: 503,
        code: 'machine_offline'
      })
    }),
    cancel: vi.fn()
  }
  const route = createRemoteRuntimeRoute({ relay })
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    void route(req, res, url.pathname, url)
  })
  running.add(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const response = await fetch(
    `http://127.0.0.1:${port}/remote-runtime/machine-b/api/env`
  )
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({
    ok: false,
    code: 'machine_offline'
  })
})
