import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyMachineNickname,
  cleanMachineNickname,
  currentMachineName,
  MACHINE_NAME_LIMIT,
  machineNameOwner,
  machineNicknameStatus,
  siblingMachines
} from './machine-name.js'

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

const row = (id, name) => ({ id, name, platform: 'darwin', previousIds: [], updatedAt: '2026-12-01T00:00:00.000Z' })

test('重名判定忽略大小写与空白，自己的行和旧身份不算冲突', () => {
  const machines = [row('a', 'DiDi'), row('b', '家里的 MacBook Pro')]
  expect(machineNameOwner(' didi ', machines)?.id).toBe('a')
  expect(machineNameOwner('DIDI', machines)?.id).toBe('a')
  expect(machineNameOwner('别的名字', machines)).toBeNull()
  expect(machineNameOwner('DiDi', machines, ['a', 'c'])).toBeNull()
  expect(machineNameOwner('家里的 MacBook Pro', machines, ['b'])).toBeNull()
})

test('昵称被其它电脑占用时不写入，并报告占用者', () => {
  applyMachineNickname('家里的 MacBook')
  const status = machineNicknameStatus('DiDi', { machines: [row('b-di', 'DiDi')] })
  expect(status.owner?.name).toBe('DiDi')
  expect(status.applied).toBe('家里的 MacBook')

  expect(applyMachineNickname('DiDi', { machines: [row('b-di', 'DiDi')] })).toBe('家里的 MacBook')
  expect(readIdentity().name).toBe('家里的 MacBook')
})

test('本机改回自己的旧名字不算重名', () => {
  applyMachineNickname('公司的 Mac')
  const id = readIdentity().id
  expect(applyMachineNickname('公司的 Mac', { machines: [row(id, '公司的 Mac')] })).toBe('公司的 Mac')
  expect(readIdentity().name).toBe('公司的 Mac')
})

test('机器清单读不到时按无冲突处理', () => {
  expect(siblingMachines()).toEqual([])
  expect(machineNicknameStatus('新名字').owner).toBeNull()
  expect(applyMachineNickname('新名字')).toBe('新名字')
})
