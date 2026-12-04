import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SessionStore,
  localSessionDatabasePath
} from '../../../../packages/mica-session/sessionStore.ts'
import { closeLocalSessionDatabase } from '../../../../packages/mica-session/localSqliteStore.ts'
import {
  FOREIGN_SESSION_CODE,
  UNVERIFIED_MACHINE_CODE,
  currentMachineId,
  ensureCurrentMachineId,
  normalizeMachineId,
  readSessionOriginMachineId,
  rejectForeignSession,
  resolveSessionOrigin
} from './session-origin'

/**
 * 归属守卫的四条规则（见 session-origin.js）：外机会话拒绝、缺归属的旧会话照常、
 * 本机身份缺失时先补再比、补不出来就拒绝。运行入口的行为见 chat-foreign-session.test.js。
 */

const LOCAL = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'

let home
const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL

function writeMachine(id) {
  writeFileSync(
    join(home, 'machine.json'),
    JSON.stringify({ version: 1, id, name: 'test machine', createdAt: '2026-01-01T00:00:00.000Z' })
  )
}

function writeSession(id, fields = {}) {
  new SessionStore(localSessionDatabasePath(home)).save({
    version: 1,
    id,
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    cwd: '/tmp/project',
    turnState: 'completed',
    ...fields,
    snapshot: {
      messageFormat: 'pi-ai-v1',
      providerId: 'provider',
      protocol: 'openai_responses',
      model: 'model',
      effort: 'medium',
      role: 'default',
      messages: [],
      conversationMessages: [],
      usageHistory: []
    }
  })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-session-origin-'))
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
  closeLocalSessionDatabase(localSessionDatabasePath(home))
  rmSync(home, { recursive: true, force: true })
})

describe('machine identity', () => {
  it('normalizes the machine id shape and rejects everything else', () => {
    expect(normalizeMachineId(` ${LOCAL.toUpperCase()} `)).toBe(LOCAL)
    expect(normalizeMachineId('not-a-uuid')).toBeNull()
    expect(normalizeMachineId('')).toBeNull()
    expect(normalizeMachineId(undefined)).toBeNull()
  })

  it('reads the local id from machine.json, and generates one on demand', () => {
    expect(currentMachineId()).toBeNull()
    writeMachine(LOCAL)
    expect(currentMachineId()).toBe(LOCAL)
    expect(ensureCurrentMachineId()).toBe(LOCAL)
  })
})

describe('session ownership', () => {
  it('treats a missing session as unknown', () => {
    writeMachine(LOCAL)
    expect(readSessionOriginMachineId('missing')).toBeUndefined()
    expect(resolveSessionOrigin('missing')).toBe('unknown')
    expect(rejectForeignSession('missing')).toBeNull()
  })

  it('keeps sessions written before originMachineId on the plain local path', () => {
    writeMachine(LOCAL)
    writeSession('legacy')
    expect(readSessionOriginMachineId('legacy')).toBeUndefined()
    expect(rejectForeignSession('legacy')).toBeNull()
  })

  it('lets this machine run its own sessions', () => {
    writeMachine(LOCAL)
    writeSession('mine', { originMachineId: LOCAL })
    expect(resolveSessionOrigin('mine')).toBe('local')
    expect(rejectForeignSession('mine')).toBeNull()
  })

  it('rejects a session from another machine and points back to its workspace', () => {
    writeMachine(LOCAL)
    writeSession('theirs', { originMachineId: REMOTE })
    expect(resolveSessionOrigin('theirs')).toBe('foreign')
    const rejection = rejectForeignSession('theirs')
    expect(rejection).toMatchObject({
      ok: false,
      code: FOREIGN_SESSION_CODE,
      originMachineId: REMOTE
    })
    expect(rejection.error).toContain('另一台电脑')
    expect(rejection.error).toContain('另一台电脑')
    expect(rejection.error).toContain('工作区')
    expect(rejection.error).toContain(REMOTE.slice(0, 8))
  })

  it('reads ownership from the SQLite metadata projection', () => {
    writeMachine(LOCAL)
    writeSession('big-theirs', { originMachineId: REMOTE })
    writeSession('big-mine', { originMachineId: LOCAL })
    expect(resolveSessionOrigin('big-theirs')).toBe('foreign')
    expect(resolveSessionOrigin('big-mine')).toBe('local')
  })

  it('generates a local identity rather than trusting a session tagged for another machine', () => {
    writeSession('theirs', { originMachineId: REMOTE })
    expect(currentMachineId()).toBeNull()
    const rejection = rejectForeignSession('theirs')
    expect(rejection).toMatchObject({ code: FOREIGN_SESSION_CODE })
    // 比对用的身份已经落盘，但补出来的 id 不是 REMOTE，所以副本仍然被拒绝。
    expect(currentMachineId()).not.toBeNull()
    expect(readSessionOriginMachineId('theirs')).toBe(REMOTE)
  })

  it('keeps a corrupt machine.json untouched and refuses the foreign copy', () => {
    writeSession('theirs', { originMachineId: REMOTE })
    writeFileSync(join(home, 'machine.json'), '{ not json')
    expect(currentMachineId()).toBeNull()
    expect(ensureCurrentMachineId()).toBeNull()
    expect(rejectForeignSession('theirs')).toMatchObject({ code: UNVERIFIED_MACHINE_CODE })
  })

  it('refuses to run when the local identity cannot be established at all', () => {
    writeSession('theirs', { originMachineId: REMOTE })
    // machine.json 的位置被目录占着：读不出、也写不进去，归属无法核对。
    mkdirSync(join(home, 'machine.json'))
    expect(ensureCurrentMachineId()).toBeNull()
    expect(resolveSessionOrigin('theirs')).toBe('unverified')
    const rejection = rejectForeignSession('theirs')
    expect(rejection).toMatchObject({
      ok: false,
      code: UNVERIFIED_MACHINE_CODE,
      originMachineId: REMOTE
    })
    expect(rejection.error).toContain('无法核对')
  })

  it('leaves origin-less sessions runnable without creating machine.json', () => {
    writeSession('legacy')
    expect(resolveSessionOrigin('legacy')).toBe('unknown')
    expect(rejectForeignSession('legacy')).toBeNull()
    expect(existsSync(join(home, 'machine.json'))).toBe(false)
  })

  it('treats a malformed origin value as unknown instead of foreign', () => {
    writeMachine(LOCAL)
    writeSession('dirty', { originMachineId: 'some-machine' })
    expect(resolveSessionOrigin('dirty')).toBe('unknown')
    expect(rejectForeignSession('dirty')).toBeNull()
  })

  it('ignores ids that are not valid session identifiers', () => {
    writeMachine(LOCAL)
    for (const id of ['', '../escape', '/etc/passwd', null, undefined]) {
      expect(rejectForeignSession(id)).toBeNull()
    }
  })

  it('accepts an explicit machine id instead of reading machine.json', () => {
    writeSession('theirs', { originMachineId: REMOTE })
    expect(resolveSessionOrigin('theirs', { machineId: REMOTE })).toBe('local')
    expect(resolveSessionOrigin('theirs', { machineId: LOCAL })).toBe('foreign')
    // 显式传但不合法：无法核对，而不是当成未知放行。
    expect(resolveSessionOrigin('theirs', { machineId: 'nope' })).toBe('unverified')
    expect(existsSync(join(home, 'machine.json'))).toBe(false)
  })
})
