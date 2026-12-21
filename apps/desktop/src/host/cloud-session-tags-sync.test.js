import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  CLOUD_SESSION_TAGS_KEY,
  createCloudSessionTagsSync,
  mergeSessionTags
} from './cloud-session-tags-sync.js'
import {
  DEFAULT_TAGS_BYTES,
  decodeSessionTags,
  encodeSessionTags
} from './session-tags-codec.js'

const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex')
const settingOf = (bytes, revision) => ({
  revision,
  value: { bytes: Buffer.from(bytes).toString('base64'), hash: hashOf(bytes) }
})
const tags = ({ options, assignments = {}, name = '标签' }) => encodeSessionTags({ name, options, assignments })
const decoded = (bytes) => decodeSessionTags(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
const option = (id, label = id, color = '#FF9500') => ({ id, label, color })

function harness({ local }) {
  let bytes = local
  const snapshots = []
  return {
    document: {
      read: () => bytes,
      replace(next, expectedHash) {
        if (expectedHash !== hashOf(bytes)) return false
        bytes = Buffer.from(next)
        return true
      }
    },
    local: () => bytes,
    setLocal: (next) => {
      bytes = Buffer.from(next)
    },
    snapshots
  }
}

async function until(check, timeoutMs = 1000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('session tags codec', () => {
  it('canonicalises assignments and drops ids without an option', () => {
    const bytes = tags({
      options: [option('later'), option('todo')],
      assignments: {
        s2: ['todo', 'later', 'ghost'],
        s1: ['later']
      }
    })
    expect(decoded(bytes)).toEqual({
      version: 1,
      name: '标签',
      options: [option('later'), option('todo')],
      assignments: { s1: ['later'], s2: ['later', 'todo'] }
    })
    // 规范字节幂等，哈希才能当 CAS 用
    expect(encodeSessionTags(decoded(bytes)).equals(bytes)).toBe(true)
  })

  it('rejects unknown versions and broken payloads', () => {
    expect(() => decodeSessionTags(Buffer.from(JSON.stringify({ version: 2, options: [], assignments: {} })))).toThrow()
    expect(() => decodeSessionTags(Buffer.from('not json'))).toThrow()
  })
})

describe('mergeSessionTags', () => {
  it('adopts the remote copy when the local file is only the seeded default', () => {
    const remote = tags({ options: [option('mine')], assignments: { s1: ['mine'] } })
    const merged = mergeSessionTags(null, DEFAULT_TAGS_BYTES, remote)
    expect(Buffer.from(merged.bytes).equals(remote)).toBe(true)
    expect(merged.conflict).toBe(false)
  })

  it('keeps an already-customised local copy when the remote copy is just the seeded default', () => {
    const local = tags({ options: [option('mine')], assignments: { s1: ['mine'] } })
    const merged = mergeSessionTags(null, local, DEFAULT_TAGS_BYTES)
    expect(Buffer.from(merged.bytes).equals(local)).toBe(true)
  })

  it('unions two independent copies without a common ancestor', () => {
    const local = tags({ options: [option('mine')], assignments: { s1: ['mine'] } })
    const remote = tags({ options: [option('theirs', '他们的')], assignments: { s2: ['theirs'] } })
    const merged = decoded(mergeSessionTags(null, local, remote).bytes)
    expect(merged.options.map((item) => item.id)).toEqual(['mine', 'theirs'])
    expect(merged.assignments).toEqual({ s1: ['mine'], s2: ['theirs'] })
  })

  it('keeps additions from both machines and honours a one-sided deletion', () => {
    const base = tags({
      options: [option('todo'), option('later'), option('gone')],
      assignments: { s1: ['todo', 'gone'] }
    })
    const local = tags({
      options: [option('todo'), option('later'), option('local-new')],
      assignments: { s1: ['todo'], s2: ['local-new'] }
    })
    const remote = tags({
      options: [option('todo'), option('later', '稍后再看'), option('gone'), option('remote-new')],
      assignments: { s1: ['todo', 'gone'], s3: ['remote-new'] }
    })
    const result = mergeSessionTags(base, local, remote)
    const merged = decoded(result.bytes)
    expect(merged.options.map((item) => item.id)).toEqual(['todo', 'later', 'local-new', 'remote-new'])
    expect(merged.options.find((item) => item.id === 'later').label).toBe('稍后再看')
    // s1 上本机摘了 gone、远端没动 → 跟随删除；远端新增的 s3 与本机新增的 s2 都在
    expect(merged.assignments).toEqual({ s1: ['todo'], s2: ['local-new'], s3: ['remote-new'] })
    expect(result.conflict).toBe(false)
  })

  it('drops assignments of an option both sides no longer keep', () => {
    const base = tags({ options: [option('todo'), option('later')], assignments: { s1: ['later'] } })
    const local = tags({ options: [option('todo')], assignments: {} })
    const remote = tags({ options: [option('todo'), option('later')], assignments: { s1: ['later'], s2: ['todo'] } })
    const merged = decoded(mergeSessionTags(base, local, remote).bytes)
    expect(merged.options.map((item) => item.id)).toEqual(['todo'])
    expect(merged.assignments).toEqual({ s2: ['todo'] })
  })

  it('merges per-session ticking without losing either side', () => {
    const base = tags({ options: [option('todo'), option('later')], assignments: { s1: ['todo'] } })
    const local = tags({ options: [option('todo'), option('later')], assignments: { s1: ['todo', 'later'] } })
    const remote = tags({ options: [option('todo'), option('later')], assignments: { s1: ['todo'], s2: ['later'] } })
    const merged = decoded(mergeSessionTags(base, local, remote).bytes)
    expect(merged.assignments).toEqual({ s1: ['todo', 'later'], s2: ['later'] })
  })

  it('flags a concurrent edit of the same option and keeps the local value', () => {
    const base = tags({ options: [option('todo', '待办', '#FF9500')] })
    const local = tags({ options: [option('todo', '本机', '#FF9500')] })
    const remote = tags({ options: [option('todo', '远端', '#FF9500')] })
    const result = mergeSessionTags(base, local, remote)
    expect(result.conflict).toBe(true)
    expect(decoded(result.bytes).options[0].label).toBe('本机')
  })
})

describe('cloud session tags sync', () => {
  it('pushes the local document with revision 0 when the service has no copy yet', async () => {
    const local = tags({ options: [option('todo')], assignments: { s1: ['todo'] } })
    const h = harness({ local })
    const writes = []
    const notices = []
    const sync = createCloudSessionTagsSync({
      document: h.document,
      notify: () => notices.push('changed'),
      pullMs: 60_000,
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => null,
      writeSetting: async (_base, key, value, expectedRevision) => {
        writes.push({ key, expectedRevision, bytes: Buffer.from(value.bytes, 'base64') })
        return 1
      }
    })
    sync.start()
    await until(() => writes.length === 1)
    sync.stop()
    expect(writes[0].key).toBe(CLOUD_SESSION_TAGS_KEY)
    expect(writes[0].expectedRevision).toBe(0)
    expect(writes[0].bytes.equals(local)).toBe(true)
    expect(notices).toEqual([])
  })

  it('pulls a remote-only copy over the seeded defaults without scheduling a push', async () => {
    const h = harness({ local: DEFAULT_TAGS_BYTES })
    const remote = tags({ options: [option('mine')], assignments: { s1: ['mine'] } })
    const writes = []
    const notices = []
    const sync = createCloudSessionTagsSync({
      document: h.document,
      notify: () => notices.push('changed'),
      pullMs: 60_000,
      pushDelayMs: 10,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => settingOf(remote, 3),
      writeSetting: async () => {
        writes.push('push')
        return 4
      }
    })
    sync.start()
    await until(() => notices.length === 1)
    expect(h.local().equals(remote)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(writes).toEqual([])
    sync.stop()
  })

  it('merges an already-customised local copy on first contact and pushes the union', async () => {
    const local = tags({ options: [option('mine')], assignments: { s1: ['mine'] } })
    const remote = tags({ options: [option('theirs', '他们的')], assignments: { s2: ['theirs'] } })
    const h = harness({ local })
    const writes = []
    const notices = []
    const sync = createCloudSessionTagsSync({
      document: h.document,
      notify: () => notices.push('changed'),
      pullMs: 60_000,
      pushDelayMs: 10,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => settingOf(remote, 3),
      writeSetting: async (_base, key, value, expectedRevision) => {
        writes.push({ key, expectedRevision, bytes: Buffer.from(value.bytes, 'base64') })
        return 4
      }
    })
    sync.start()
    await until(() => notices.length === 1)
    const merged = decoded(h.local())
    expect(merged.options.map((item) => item.id)).toEqual(['mine', 'theirs'])
    expect(merged.assignments).toEqual({ s1: ['mine'], s2: ['theirs'] })
    await until(() => writes.length === 1)
    sync.stop()
    expect(writes[0].expectedRevision).toBe(3)
    expect(writes[0].bytes.equals(h.local())).toBe(true)
  })

  it('three-way merges a 409 conflict and retries with the new revision', async () => {
    const base = tags({ options: [option('todo'), option('later')], assignments: { s1: ['todo'] } })
    const local = tags({ options: [option('todo'), option('later')], assignments: { s1: ['todo'], s2: ['later'] } })
    const remote = tags({ options: [option('todo'), option('later', '稍后'), option('new')], assignments: { s1: ['todo', 'new'] } })
    const h = harness({ local })
    let server = settingOf(base, 1)
    let writes = 0
    const sync = createCloudSessionTagsSync({
      document: h.document,
      notify: () => {},
      pullMs: 60_000,
      pushDelayMs: 60_000,
      resolveUrl: () => 'http://127.0.0.1:1',
      readSetting: async () => server,
      writeSetting: async (_base, _key, value, expectedRevision) => {
        writes += 1
        if (writes === 1) {
          server = settingOf(remote, 2)
          throw new Error('conflict')
        }
        expect(expectedRevision).toBe(2)
        const bytes = Buffer.from(value.bytes, 'base64')
        server = settingOf(bytes, 3)
        return 3
      }
    })
    expect(await sync.pull()).toBe(true) // 基线对齐（本地是 base 的变体 → 合并/替换后对齐）
    h.setLocal(local)
    expect(await sync.push()).toBe(true)
    expect(writes).toBe(2)
    const final = decoded(Buffer.from(server.value.bytes, 'base64'))
    expect(final.assignments).toEqual({ s1: ['todo', 'new'], s2: ['later'] })
    expect(final.options.find((item) => item.id === 'later').label).toBe('稍后')
    sync.stop()
  })
})
