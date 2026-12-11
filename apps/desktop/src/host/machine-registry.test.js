import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyServerMachineRows, createMachineRegistry } from './machine-registry.js'

const LOCAL = 'a1ab0763-c41d-40a0-ad63-a498123f2234'
const OLD = '7a0a9f76-5994-4357-8ebb-cfd7ead1cb43'
const OTHER = 'fcaabb85-baa1-428f-b0d3-ffb07b3eb133'

function makeRegistry() {
  const dir = mkdtempSync(join(tmpdir(), 'mica-machines-'))
  const current = {
    version: 1,
    id: LOCAL,
    name: '家里的 Mac',
    createdAt: '2026-11-29T17:17:41.032Z',
    previousIds: [OLD]
  }
  writeFileSync(join(dir, 'machine.json'), JSON.stringify(current))
  const registry = createMachineRegistry({ directory: () => dir, readLocal: () => current })
  return { dir, registry, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('local mode exposes only the current machine identity', () => {
  const { registry, done } = makeRegistry()
  try {
    expect(registry.view()).toEqual({
      id: LOCAL,
      previousIds: [OLD],
      machines: [
        expect.objectContaining({
          id: LOCAL,
          name: '家里的 Mac',
          previousIds: [OLD]
        })
      ]
    })
  } finally {
    done()
  }
})

test('server machine rows replace stale local cloud rows and keep identity aliases', () => {
  const base = {
    id: LOCAL,
    previousIds: [OLD],
    machines: [{ id: OLD, name: '家里的 Macbook', previousIds: [] }]
  }
  expect(
    applyServerMachineRows(base, {
      machines: [
        { machineId: OTHER, machineName: 'Didi的 Mac', previousIds: [] },
        { machineId: LOCAL, machineName: '家里的 MAC', previousIds: [OLD, 'retired-2'] }
      ]
    })
  ).toEqual({
    id: LOCAL,
    previousIds: [OLD, 'retired-2'],
    machines: [
      { id: OTHER, name: 'Didi的 Mac', previousIds: [] },
      { id: LOCAL, name: '家里的 MAC', previousIds: [OLD, 'retired-2'] }
    ]
  })
})
