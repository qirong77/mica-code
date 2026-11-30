import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyMachineNickname, cleanMachineNickname, currentMachineName, MACHINE_NAME_LIMIT } from './machine-name.js'

let home
let previousHome

beforeEach(() => {
  previousHome = process.env.MICA_HOME
  home = mkdtempSync(join(tmpdir(), 'mica-nickname-'))
  process.env.MICA_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const identityFile = () => join(home, 'machine.json')
const readIdentity = () => JSON.parse(readFileSync(identityFile(), 'utf8'))

test('昵称折叠空白、按字符截断', () => {
  expect(cleanMachineNickname('  家里的   MacBook   Pro ')).toBe('家里的 MacBook Pro')
  expect(cleanMachineNickname(null)).toBe('')
  expect(cleanMachineNickname('一'.repeat(MACHINE_NAME_LIMIT + 8))).toHaveLength(MACHINE_NAME_LIMIT)
})

test('填写昵称后写进 machine.json，旧身份历史保留', () => {
  applyMachineNickname('临时机')
  const before = readIdentity()
  expect(before.name).toBe('临时机')

  applyMachineNickname('家里的 MacBook Pro')
  const after = readIdentity()
  expect(after.name).toBe('家里的 MacBook Pro')
  expect(after.id).toBe(before.id)
  expect(after.previousIds).toEqual(before.previousIds ?? [])
  expect(existsSync(identityFile())).toBe(true)
})

test('清空昵称回落到主机名，不留下空名字', () => {
  applyMachineNickname('公司的 Mac')
  applyMachineNickname('   ')
  const expected = hostname().replace(/\.local$/, '') || 'Mica machine'
  expect(readIdentity().name).toBe(expected)
  expect(currentMachineName()).toBe(expected)
})
