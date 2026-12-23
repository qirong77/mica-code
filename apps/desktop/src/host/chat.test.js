import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPanelTiming } from './panel-timing'

test('panel timing records bounded, anonymous slow dispatch stages', () => {
  let time = 0
  const records = []
  const timing = createPanelTiming({ now: () => time, log: (record) => records.push(record) })
  let measure = timing.start()
  time = 20
  let finish = measure.dispatched({ firstHostOutputAt: 200 })
  time = 600
  finish(true)
  assert.deepEqual(records, [
    {
      host: 'spawned',
      joined: false,
      preparationMs: 20,
      roundTripMs: 580,
      firstOutputWaitMs: 180,
      ok: true,
      suppressed: 0
    }
  ])

  time = 700
  measure = timing.start({ existing: true })
  finish = measure.dispatched({})
  time = 1300
  finish(false)
  assert.equal(records.length, 1)

  time = 11000
  measure = timing.start({ existing: true })
  time = 11010
  finish = measure.dispatched({ firstHostOutputAt: 500 })
  time = 11550
  finish(false)
  assert.deepEqual(records[1], {
    host: 'existing',
    joined: false,
    preparationMs: 10,
    roundTripMs: 540,
    firstOutputWaitMs: 0,
    ok: false,
    suppressed: 1
  })
})

test('fast requests are silent and missing host output remains unknown', () => {
  let time = 0
  const records = []
  const timing = createPanelTiming({ now: () => time, log: (record) => records.push(record) })
  let finish = timing.start().dispatched(null)
  time = 499
  finish(false)
  assert.equal(records.length, 0)
  finish = timing.start().dispatched(null)
  time = 1000
  finish(false)
  assert.equal(records[0].firstOutputWaitMs, null)
  assert.equal(records[0].ok, false)
})

test('concurrent slow plugins report their own waits without request contents', () => {
  let time = 100
  const records = []
  const timing = createPanelTiming({ now: () => time, log: (entry) => records.push(entry) })
  const run = { hostSpawnAt: 220, hostReadyAt: 700, child: { pid: 123 }, cwd: 'private' }
  const first = timing.start({ pluginId: 'alpha' })
  time = 300
  const second = timing.start({ pluginId: 'beta', joined: true, existing: true })
  time = 701
  const finishes = [first.dispatched(run), second.dispatched(run)]
  time = 850
  for (const finish of finishes) finish(true)
  assert.equal(records.length, 2)
  assert.equal(records[0].beforeSpawnMs, 120)
  assert.equal(records[0].handshakeWaitMs, 480)
  assert.equal(records[1].plugin, 'beta')
  assert.equal(records[1].joined, true)
  assert.equal(records[1].hostPid, 123)
  assert.equal(records[1].handshakeWaitMs, 400)
  assert.equal(records[1].beforeSpawnMs, undefined)
  assert.ok(!JSON.stringify(records).includes('private'))
})
