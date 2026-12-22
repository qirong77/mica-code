import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { acquireProcessLock } from '@packages/mica-common/processLock.js'
import {
  readSessionAnnotations,
  sessionAnnotationsPath
} from '@packages/mica-plugin/sessionAnnotations.js'
import {
  BUILTIN_TAGS_FILE,
  DEFAULT_BUILTIN_TAGS,
  applyBuiltinSessionTags,
  createBuiltinTagsDocument,
  listSessionAnnotations,
  readAnnotationOptions,
  replaceAnnotationOptions,
  seedBuiltinTags,
  setAnnotationBroadcaster,
  setBuiltinTagsSyncScheduler,
  setSessionAnnotation
} from './session-annotations'
import { encodeSessionTags } from './session-tags-codec.js'

let directory
let previousHome

function providerOf(providers, pluginId) {
  return providers.find((provider) => provider.pluginId === pluginId)
}

function writePluginAnnotations(pluginId, data) {
  const target = sessionAnnotationsPath(directory, pluginId)
  mkdirSync(join(directory, 'plugin-data', pluginId), { recursive: true })
  writeFileSync(target, JSON.stringify(data))
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mica-session-annotations-'))
  previousHome = process.env.MICA_HOME
  process.env.MICA_HOME = directory
  writePluginAnnotations('labels', {
    version: 1,
    name: 'Labels',
    options: [
      { id: 'red', label: 'Red', color: '#FF3B30' },
      { id: 'blue', label: 'Blue', color: '#007AFF' }
    ],
    assignments: {}
  })
})

afterEach(() => {
  setBuiltinTagsSyncScheduler(null)
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  rmSync(directory, { recursive: true, force: true })
})

describe('built-in session tags', () => {
  it('第一次读就写出 待办 / 稍后 / 参考，并排在插件来源之前', () => {
    const { providers } = listSessionAnnotations()
    expect(providers.map((provider) => provider.pluginId)).toEqual(['session-tags', 'labels'])
    const tags = providerOf(providers, 'session-tags')
    expect(tags.name).toBe('标签')
    expect(tags.options).toEqual(DEFAULT_BUILTIN_TAGS.map((tag) => ({ ...tag })))
    expect(tags.assignments).toEqual({})
    expect(existsSync(join(directory, BUILTIN_TAGS_FILE))).toBe(true)
    // 标签不再是一个插件：数据不在 plugin-data 下。
    expect(existsSync(join(directory, 'plugin-data', 'session-tags'))).toBe(false)
  })

  it('已有文件一律不动：删空、手改都保留原样', () => {
    writeFileSync(
      join(directory, BUILTIN_TAGS_FILE),
      JSON.stringify({ version: 1, name: '标签', options: [], assignments: { s1: ['todo'] } })
    )
    seedBuiltinTags()
    const tags = providerOf(listSessionAnnotations().providers, 'session-tags')
    expect(tags.options).toEqual([])
    expect(tags.assignments).toEqual({ s1: ['todo'] })
  })

  it('内置化之前插件留下的标签与归属原样接过来，旧目录不再被当成来源', () => {
    writePluginAnnotations('session-tags', {
      version: 1,
      name: '标签',
      options: [{ id: 'mine', label: '我的', color: '#FF3B30' }],
      assignments: { 'session-1': ['mine'] }
    })
    const { providers } = listSessionAnnotations()
    expect(providers.filter((provider) => provider.pluginId === 'session-tags')).toHaveLength(1)
    const tags = providerOf(providers, 'session-tags')
    expect(tags.options.map((option) => option.label)).toEqual(['我的'])
    expect(tags.assignments).toEqual({ 'session-1': ['mine'] })
    expect(existsSync(join(directory, 'plugin-data', 'session-tags'))).toBe(false)
  })

  it('旧目录没搬走时也不会在侧栏多出一份同名来源', () => {
    writeFileSync(
      join(directory, BUILTIN_TAGS_FILE),
      JSON.stringify({ version: 1, name: '标签', options: [], assignments: {} })
    )
    writePluginAnnotations('session-tags', {
      version: 1,
      name: '标签',
      options: [{ id: 'x', label: '旧的', color: '#FF3B30' }],
      assignments: {}
    })
    const { providers } = listSessionAnnotations()
    expect(providers.filter((provider) => provider.pluginId === 'session-tags')).toHaveLength(1)
  })

  it('打标与增删都写 home 根上的那份文件', () => {
    listSessionAnnotations()
    const toggled = setSessionAnnotation({
      pluginId: 'session-tags',
      sessionId: 'session-1',
      optionId: 'todo',
      on: true
    })
    expect(toggled.ok).toBe(true)
    expect(providerOf(toggled.providers, 'session-tags').assignments['session-1']).toEqual(['todo'])

    const replaced = replaceAnnotationOptions({
      pluginId: 'session-tags',
      options: [{ id: 'solo', label: '唯一', color: '#007AFF' }]
    })
    expect(replaced.ok).toBe(true)
    expect(providerOf(replaced.providers, 'session-tags').options).toHaveLength(1)
    expect(providerOf(replaced.providers, 'session-tags').assignments).toEqual({})

    const stored = JSON.parse(readFileSync(join(directory, BUILTIN_TAGS_FILE), 'utf8'))
    expect(stored.options.map((option) => option.id)).toEqual(['solo'])
    expect(stored.assignments).toEqual({})
  })

  it('读来源色板时内置标签按需落盘', () => {
    const result = readAnnotationOptions({ pluginId: 'session-tags' })
    expect(result.ok).toBe(true)
    expect(result.options.map((option) => option.id)).toEqual(['todo', 'later', 'reference'])
  })

  it('给定时任务会话自动打上缺失的标签，广播并排队同步', () => {
    const seen = []
    let scheduled = 0
    try {
      setAnnotationBroadcaster((channel, payload) => seen.push({ channel, payload }))
      setBuiltinTagsSyncScheduler(() => {
        scheduled += 1
      })
      const result = applyBuiltinSessionTags({ sessionId: 'session-auto', tags: ['Scheduled'] })
      expect(result.ok).toBe(true)
      expect(result.created.map((option) => option.label)).toEqual(['Scheduled'])
      const tags = providerOf(listSessionAnnotations().providers, 'session-tags')
      const assigned = tags.assignments['session-auto']
      expect(assigned).toHaveLength(1)
      expect(tags.options.find((option) => option.id === assigned[0])?.label).toBe('Scheduled')
      expect(seen).toEqual([
        { channel: 'annotations:changed', payload: { pluginId: 'session-tags' } }
      ])
      expect(scheduled).toBe(1)

      // 同名标签复用同一个 option，不重复创建
      const again = applyBuiltinSessionTags({ sessionId: 'session-other', tags: ['Scheduled'] })
      expect(again.ok).toBe(true)
      expect(again.created).toEqual([])
      const options = providerOf(listSessionAnnotations().providers, 'session-tags').options
      expect(options.filter((option) => option.label === 'Scheduled')).toHaveLength(1)
    } finally {
      setAnnotationBroadcaster(null)
    }
  })
})

describe('session annotation host writes', () => {
  it('applies an explicit state without toggling it back', () => {
    const result = setSessionAnnotation({
      pluginId: 'labels',
      sessionId: 'session-1',
      optionId: 'red',
      on: true
    })
    expect(result.ok).toBe(true)
    expect(providerOf(result.providers, 'labels').assignments['session-1']).toEqual(['red'])
    expect(
      providerOf(listSessionAnnotations().providers, 'labels').assignments['session-1']
    ).toEqual(['red'])
  })

  it('refuses to read-modify-write while a plugin command holds the same lock', () => {
    const release = acquireProcessLock(`${sessionAnnotationsPath(directory, 'labels')}.lock`)
    try {
      const result = setSessionAnnotation({
        pluginId: 'labels',
        sessionId: 'session-1',
        optionId: 'blue'
      })
      expect(result).toEqual({ ok: false, error: '其他会话正在更新标记，稍后重试' })
    } finally {
      release()
    }
  })
})

describe('session annotation options', () => {
  afterEach(() => {
    setAnnotationBroadcaster(null)
  })

  it('reads the plugin options with per-option usage counts', () => {
    setSessionAnnotation({ pluginId: 'labels', sessionId: 'session-1', optionId: 'red', on: true })
    const result = readAnnotationOptions({ pluginId: 'labels' })
    expect(result.ok).toBe(true)
    expect(result.options).toHaveLength(2)
    expect(result.counts).toEqual({ red: 1, blue: 0 })
  })

  it('replaces the whole option list and reports the normalized result', () => {
    const result = replaceAnnotationOptions({
      pluginId: 'labels',
      options: [
        { id: 'tag-1', label: '待办', color: '#FF3B30' },
        // 非法颜色由宿主归一化退成灰色，来源那边拿到的是落盘的真实值
        { id: 'tag-2', label: '进行中', color: 'nope' }
      ]
    })
    expect(result.ok).toBe(true)
    expect(result.options.map((option) => option.label)).toEqual(['待办', '进行中'])
    expect(result.options[1].color).toBe('#8E8E93')
    expect(readSessionAnnotations(directory, 'labels').options).toHaveLength(2)
  })

  it('drops assignments of deleted options instead of leaving dead ids', () => {
    setSessionAnnotation({ pluginId: 'labels', sessionId: 'session-1', optionId: 'red', on: true })
    const result = replaceAnnotationOptions({
      pluginId: 'labels',
      options: [{ id: 'blue', label: 'Blue', color: '#007AFF' }]
    })
    expect(result.ok).toBe(true)
    const stored = readSessionAnnotations(directory, 'labels')
    expect(stored.options.map((option) => option.id)).toEqual(['blue'])
    expect(stored.assignments).toEqual({})
  })

  it('broadcasts after a successful write so every window redraws the dots', () => {
    const seen = []
    setAnnotationBroadcaster((channel, payload) => seen.push({ channel, payload }))
    replaceAnnotationOptions({ pluginId: 'labels', options: [] })
    expect(seen).toEqual([{ channel: 'annotations:changed', payload: { pluginId: 'labels' } }])
  })

  it('refuses unknown sources and non-array payloads', () => {
    expect(readAnnotationOptions({ pluginId: 'nope' })).toEqual({
      ok: false,
      error: '这个来源还没有标记数据'
    })
    expect(readAnnotationOptions({ pluginId: '../evil' }).ok).toBe(false)
    expect(replaceAnnotationOptions({ pluginId: 'labels', options: null }).ok).toBe(false)
  })

  it('refuses to read-modify-write while a plugin command holds the same lock', () => {
    const release = acquireProcessLock(`${sessionAnnotationsPath(directory, 'labels')}.lock`)
    try {
      expect(replaceAnnotationOptions({ pluginId: 'labels', options: [] })).toEqual({
        ok: false,
        error: '其他会话正在更新标记，稍后重试'
      })
    } finally {
      release()
    }
  })
})

describe('built-in tags document (cloud sync input)', () => {
  it('旧插件留下的空标签表也原样承接，不让预置默认值长回来', () => {
    writePluginAnnotations('session-tags', {
      version: 1,
      name: '标签',
      options: [],
      assignments: {}
    })
    const { providers } = listSessionAnnotations()
    expect(providerOf(providers, 'session-tags').options).toEqual([])
    expect(existsSync(join(directory, 'plugin-data', 'session-tags'))).toBe(false)
  })

  it('读写规范字节，并对哈希做 CAS 校验', () => {
    const document = createBuiltinTagsDocument(directory)
    const current = document.read()
    expect(Buffer.isBuffer(current)).toBe(true)
    const currentHash = createHash('sha256').update(current).digest('hex')
    const next = encodeSessionTags({
      name: '标签',
      options: [{ id: 'solo', label: '唯一', color: '#007AFF' }],
      assignments: { s1: ['solo'] }
    })
    expect(document.replace(next, 'deadbeef')).toBe(false)
    expect(document.replace(next, currentHash)).toBe(true)
    expect(document.read().equals(next)).toBe(true)
    const tags = providerOf(listSessionAnnotations().providers, 'session-tags')
    expect(tags.options.map((option) => option.id)).toEqual(['solo'])
    expect(tags.assignments).toEqual({ s1: ['solo'] })
  })

  it('内置标签本地改完通知同步调度；插件来源不触发', () => {
    const calls = []
    setBuiltinTagsSyncScheduler(() => calls.push('scheduled'))
    listSessionAnnotations()
    setSessionAnnotation({ pluginId: 'labels', sessionId: 's1', optionId: 'red', on: true })
    expect(calls).toEqual([])
    setSessionAnnotation({ pluginId: 'session-tags', sessionId: 's1', optionId: 'todo', on: true })
    replaceAnnotationOptions({
      pluginId: 'session-tags',
      options: [{ id: 'todo', label: '待办', color: '#FF9500' }]
    })
    expect(calls).toHaveLength(2)
  })
})
