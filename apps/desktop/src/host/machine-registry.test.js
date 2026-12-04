import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createMachineRegistry, MACHINES_SYNC_KEY } from './machine-registry.js'

const LOCAL = 'a1ab0763-c41d-40a0-ad63-a498123f2234'
const OLD = '7a0a9f76-5994-4357-8ebb-cfd7ead1cb43'
const OTHER = 'fcaabb85-baa1-428f-b0d3-ffb07b3eb133'

function makeRegistry(identity = { id: LOCAL, name: '家里的 Mac', createdAt: '2026-11-29T17:17:41.032Z', previousIds: [OLD] }) {
  const dir = mkdtempSync(join(tmpdir(), 'mica-machines-'))
  const current = { version: 1, ...identity }
  writeFileSync(join(dir, 'machine.json'), JSON.stringify(current))
  const registry = createMachineRegistry({ directory: () => dir, readLocal: () => current })
  return { dir, current, registry, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const hashOf = (bytes) => (bytes ? createHash('sha256').update(bytes).digest('hex') : null)

test('publishes only its own row and keeps foreign rows from the cloud copy', () => {
  const { registry, done } = makeRegistry()
  try {
    const cloud = Buffer.from(
      JSON.stringify({
        version: 1,
        machines: [
          { id: OTHER, name: '公司的 Mac', platform: 'darwin', previousIds: [], updatedAt: '2026-11-30T08:54:12.173Z' },
          { id: LOCAL, name: '旧名字', previousIds: [], updatedAt: '2026-01-01T00:00:00.000Z' }
        ]
      })
    )
    expect(registry.document.replace(cloud, null)).toBe(false)
    // 云端那份先落盘（本机行以本机为准），随后导出的清单里两台机器都在，本机用新名字。
    expect(registry.document.replace(cloud, hashOf(registry.document.read()))).toBe(true)
    const rows = registry.list()
    expect(rows.map((row) => row.id).sort()).toEqual([LOCAL, OTHER].sort())
    expect(rows.find((row) => row.id === LOCAL)).toMatchObject({ name: '家里的 Mac', previousIds: [OLD] })
    expect(JSON.parse(registry.document.read().toString('utf8')).machines).toHaveLength(2)
  } finally {
    done()
  }
})

test('three-way merge is a union: neither side loses its own machine row', () => {
  const { registry, done } = makeRegistry()
  try {
    const mine = registry.document.read()
    const remote = Buffer.from(
      JSON.stringify({ version: 1, machines: [{ id: OTHER, name: '公司的 Mac', previousIds: [], updatedAt: '2026-11-30T08:54:12.173Z' }] })
    )
    const { bytes } = registry.document.merge(null, mine, remote)
    const rows = JSON.parse(bytes.toString('utf8')).machines
    expect(rows.map((row) => row.name).sort()).toEqual(['公司的 Mac', '家里的 Mac'])
    expect(MACHINES_SYNC_KEY).toBe('desktop/machines.json')
  } finally {
    done()
  }
})

test('identity changes (name, previous ids) show up in the view without touching other rows', () => {
  const { dir, current, registry, done } = makeRegistry()
  try {
    current.name = '家里的 MacBook'
    writeFileSync(join(dir, 'machine.json'), JSON.stringify(current))
    writeFileSync(
      join(dir, 'desktop-machines.json'),
      JSON.stringify({
        version: 1,
        machines: [{ id: OTHER, name: 'Didi的 Mac', platform: 'darwin', previousIds: [], updatedAt: '2026-11-30T08:54:12.173Z' }]
      })
    )
    const view = registry.view()
    expect(view).toMatchObject({ id: LOCAL, previousIds: [OLD] })
    expect(view.machines[0]).toMatchObject({ id: LOCAL, name: '家里的 MacBook' })
    expect(view.machines[1]).toMatchObject({ id: OTHER, name: 'Didi的 Mac' })
    expect(readFileSync(join(dir, 'machine.json'), 'utf8')).toContain('家里的 MacBook')
  } finally {
    done()
  }
})
