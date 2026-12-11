import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

// 宿主模块在顶层 import electron：这里的测试只需要 ipcMain.handle 的登记表。
const handlers = new Map()
mock.module('electron', () => ({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) } }))

const {
  applyGitComparePins,
  gitComparePinsFile,
  readGitComparePinsFile,
  registerGitComparePinsIpc,
  stopGitComparePinsWatch
} = await import('./git-compare-pins')
registerGitComparePinsIpc()

/** 直连登记表，和页面走 /api/invoke 到的是同一个 handler。 */
const invoke = (payload) => handlers.get('git:compare-pins')({}, payload)

let home
const previousHome = process.env.MICA_HOME

beforeEach(async () => {
  if (home) await rm(home, { recursive: true, force: true })
  home = await mkdtemp(path.join(tmpdir(), 'mica-pins-home-'))
  process.env.MICA_HOME = home
})

afterAll(async () => {
  stopGitComparePinsWatch()
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (home) await rm(home, { recursive: true, force: true })
})

describe('git:compare-pins', () => {
  it('starts empty when the file does not exist', () => {
    expect(readGitComparePinsFile()).toEqual([])
    expect(invoke({ action: 'list' })).toMatchObject({ ok: true, pins: [] })
  })

  it('writes a pin to $MICA_HOME and reads it back', async () => {
    const result = invoke({
      action: 'put',
      pin: {
        repository: '/repo/mis',
        head: 'feat_x',
        base: 'master',
        label: '需求 A',
        source: 'job:demo'
      }
    })
    expect(result.ok).toBe(true)
    expect(result.pin).toMatchObject({ repository: '/repo/mis', head: 'feat_x', base: 'master' })
    const document = JSON.parse(await readFile(gitComparePinsFile(), 'utf8'))
    expect(document.version).toBe(1)
    expect(document.pins).toHaveLength(1)
    expect(readGitComparePinsFile()[0].label).toBe('需求 A')
  })

  it('keeps one entry per comparison and refreshes the timestamp', () => {
    invoke({ action: 'put', pin: { repository: '/repo/mis', head: 'feat_x', base: 'master' } })
    const first = readGitComparePinsFile()[0]
    invoke({ action: 'put', pin: { repository: '/repo/mis', head: 'feat_x', base: 'master' } })
    const pins = readGitComparePinsFile()
    expect(pins).toHaveLength(1)
    expect(pins[0].updatedAt).toBeGreaterThanOrEqual(first.updatedAt)
  })

  it('rejects a pin without a repository instead of writing an empty row', () => {
    const result = invoke({ action: 'put', pin: { head: 'feat_x' } })
    expect(result.ok).toBe(false)
    expect(readGitComparePinsFile()).toEqual([])
  })

  it('removes by repository + refs, which is what scripts have at hand', () => {
    invoke({ action: 'put', pin: { repository: '/repo/mis', head: 'feat_x', base: 'master' } })
    invoke({ action: 'put', pin: { repository: '/repo/sass', head: 'feat_x', base: 'master' } })
    const result = invoke({ action: 'remove', pin: { repository: '/repo/mis', head: 'feat_x', base: 'master' } })
    expect(result.ok).toBe(true)
    expect(result.pins.map((pin) => pin.repository)).toEqual(['/repo/sass'])
  })

  it('picks up entries another process wrote into the file', async () => {
    await writeFile(
      gitComparePinsFile(),
      JSON.stringify({
        version: 1,
        pins: [{ repository: '/repo/mis', head: 'job_branch', base: 'master', label: '脚本写的' }]
      }),
      'utf8'
    )
    expect(readGitComparePinsFile()[0]).toMatchObject({ label: '脚本写的', head: 'job_branch' })
  })

  it('reports an unknown action without touching the file', () => {
    const result = invoke({ action: 'explode' })
    expect(result.ok).toBe(false)
    expect(result.pins).toEqual([])
  })
})
