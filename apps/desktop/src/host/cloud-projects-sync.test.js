import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { createCloudProjectsSync, CLOUD_PROJECTS_KEY } from './cloud-projects-sync'

const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex')
const settingOf = (bytes, revision) => ({
  revision,
  value: { bytes: Buffer.from(bytes).toString('base64'), hash: hashOf(bytes) }
})
const projectBytes = ({ name = 'G', ids = ['s1'], order = ids } = {}) => Buffer.from(JSON.stringify({
  version: 1,
  groups: [{ id: 'g', name, parentId: null, createdAt: 1 }],
  assignments: Object.fromEntries(ids.map((id) => [id, 'g'])),
  order: { g: order }
}))
const textOf = (bytes) => Buffer.from(bytes).toString()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function harness({ local = 'local-v1' } = {}) {
  let bytes = local
  let replaceCalls = 0
  const pushes = []
  const document = {
    read: () => bytes,
    replace(next, expectedHash) {
      replaceCalls++
      if (expectedHash !== hashOf(bytes)) return false
      bytes = String(next)
      return true
    }
  }
  return {
    document,
    setLocal: (next) => {
      bytes = next
    },
    local: () => bytes,
    replaceCalls: () => replaceCalls,
    pushes
  }
}

describe('cloud projects sync', () => {
  it('retries temporary errors but stops requests to an incompatible endpoint', async () => {
    const h = harness()
    let reads = 0
    let base = 'https://one.test/'
    const sync = createCloudProjectsSync({
      document: h.document,
      resolveUrl: () => base,
      readSetting: async () => {
        if (++reads === 1) throw new Error('unavailable')
        if (reads === 2) throw Object.assign(new Error(), { code: 'unsupported_wire_version' })
        return settingOf('new', 1)
      }
    })
    expect(await sync.pull()).toBe(false)
    expect(await sync.pull()).toBe(false)
    expect(await sync.pull()).toBe(false)
    expect(await sync.push()).toBe(false)
    expect(reads).toBe(2)
    expect(h.replaceCalls()).toBe(0)
    base = 'https://two.test/'
    expect(await sync.pull()).toBe(true)
    expect(h.local()).toBe('new')
  })

  it('halts both directions after an incompatible PUT and preserves local changes', async () => {
    const h = harness()
    let calls = 0
    const sync = createCloudProjectsSync({
      document: h.document,
      resolveUrl: () => 'https://one.test/',
      readSetting: async () => { calls++; return null },
      writeSetting: async () => {
        calls++
        throw Object.assign(new Error(), { code: 'unsupported_wire_version' })
      }
    })
    expect(await sync.push()).toBe(false)
    expect(await sync.pull()).toBe(false)
    expect(await sync.push()).toBe(false)
    expect(calls).toBe(2)
    expect(h.local()).toBe('local-v1')
  })

  it('does not let an older in-flight pull overwrite a newer local edit', async () => {
    const h = harness()
    const pulled = deferred()
    const sync = createCloudProjectsSync({
      document: h.document,
      notify: () => {},
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: () => pulled.promise,
      writeSetting: async (_base, _key, value) => {
        h.pushes.push(value)
        return 1
      }
    })
    const pullPromise = sync.pull()
    // The user creates/renames a group while the first pull is still in flight.
    h.setLocal('local-new-group')
    sync.schedule()
    pulled.resolve(settingOf('remote-old', 4))
    await pullPromise
    expect(h.local()).toBe('local-new-group')
    expect(h.replaceCalls()).toBe(0)
    sync.stop()
  })

  it('schedules a follow-up push when a second edit lands during an active push', async () => {
    const h = harness({ local: 'v1' })
    const firstWrite = deferred()
    let revision = 0
    const sync = createCloudProjectsSync({
      document: h.document,
      notify: () => {},
      pushDelayMs: 15,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => null,
      writeSetting: (_base, key, value, expectedRevision) => {
        expect(key).toBe(CLOUD_PROJECTS_KEY)
        h.pushes.push({ bytes: Buffer.from(value.bytes, 'base64').toString(), expectedRevision })
        if (h.pushes.length === 1) return firstWrite.promise
        revision += 1
        return Promise.resolve(revision)
      }
    })
    const first = sync.push()
    h.setLocal('v2')
    sync.schedule()
    // Let the debounce timer fire while the first PUT is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(h.pushes).toHaveLength(1)
    firstWrite.resolve(1)
    await first
    // The finally branch notices the generation changed and writes v2.
    for (let i = 0; i < 100 && h.pushes.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(h.pushes).toHaveLength(2)
    expect(h.pushes[0]).toEqual({ bytes: 'v1', expectedRevision: 0 })
    expect(h.pushes[1]).toEqual({ bytes: 'v2', expectedRevision: 1 })
    sync.stop()
  })

  it('keeps the local document after repeated conflicts instead of overwriting it', async () => {
    const remote = projectBytes({ name: 'remote-newer' })
    const h = harness({ local: textOf(projectBytes({ name: 'local-edit' })) })
    const notices = []
    const sync = createCloudProjectsSync({
      document: h.document,
      notify: () => notices.push('changed'),
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => settingOf(remote, 9),
      writeSetting: async () => {
        throw new Error('conflict')
      }
    })
    sync.schedule()
    await sync.push()
    await sync.pull()
    expect(h.local()).toBe(textOf(projectBytes({ name: 'local-edit' })))
    expect(notices).toEqual([])
    sync.stop()
  })

  it('three-way merges an independent remote edit and retries with the new revision', async () => {
    const base = projectBytes({ ids: ['s1', 's2'], order: ['s1', 's2'] })
    const local = projectBytes({ name: 'local rename', ids: ['s1', 's2'], order: ['s2', 's1'] })
    const remote = projectBytes({ ids: ['s1', 's2', 's3'], order: ['s1', 's2', 's3'] })
    const h = harness({ local: textOf(base) })
    const notices = []
    let server = { bytes: base, revision: 1 }
    let writes = 0
    const sync = createCloudProjectsSync({
      document: h.document,
      notify: () => notices.push('changed'),
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => settingOf(server.bytes, server.revision),
      writeSetting: async (_base, key, value, expectedRevision) => {
        expect(key).toBe(CLOUD_PROJECTS_KEY)
        writes += 1
        if (writes === 1) {
          server = { bytes: remote, revision: 2 }
          throw new Error('conflict')
        }
        expect(expectedRevision).toBe(2)
        server = { bytes: Buffer.from(value.bytes, 'base64'), revision: 3 }
        return 3
      }
    })

    await sync.pull()
    h.setLocal(textOf(local))
    expect(await sync.push()).toBe(true)

    const result = JSON.parse(textOf(server.bytes))
    expect(result.groups[0].name).toBe('local rename')
    expect(result.order.g).toEqual(['s2', 's1', 's3'])
    expect(result.assignments).toEqual({ s1: 'g', s2: 'g', s3: 'g' })
    expect(writes).toBe(2)
    expect(notices).toEqual(['changed'])
    sync.stop()
  })

  it('ignores an older pull response that resolves after a newer server revision', async () => {
    const h = harness({ local: 'local-v1' })
    let reads = 0
    const sync = createCloudProjectsSync({
      document: h.document,
      notify: () => {},
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => {
        reads += 1
        return reads === 1 ? settingOf('remote-newer', 5) : settingOf('remote-stale', 3)
      },
      writeSetting: async () => 0
    })
    expect(await sync.pull()).toBe(true)
    expect(h.local()).toBe('remote-newer')
    expect(await sync.pull()).toBe(false)
    expect(h.local()).toBe('remote-newer')
    sync.stop()
  })
})
