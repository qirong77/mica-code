import { describe, expect, it } from 'bun:test'
import {
  createDocumentTaskQueue,
  documentKey,
  editorOptionsForTab,
  isDocumentKey,
  planDocumentOpen,
  readFileWithEditor,
  saveDocumentTab,
  uniqueDocumentTitle
} from './files-document'

function tabFor(id, content = '') {
  return { path: documentKey(id), model: { getValue: () => content, setValue: () => {} } }
}

describe('readFileWithEditor', () => {
  it('starts the file read and Monaco before either has finished', async () => {
    let finishRead, finishRuntime
    const waiting = readFileWithEditor(
      () => new Promise((resolve) => { finishRead = resolve }),
      () => new Promise((resolve) => { finishRuntime = resolve })
    )
    expect(typeof finishRead).toBe('function')
    expect(typeof finishRuntime).toBe('function')
    finishRead({ content: 'ready' })
    const { result, runtime } = await waiting
    expect(result.content).toBe('ready')
    finishRuntime('module')
    expect(await runtime).toBe('module')
  })

  it('reports an invalid file without waiting for the speculative runtime', async () => {
    await expect(readFileWithEditor(
      async () => { throw new Error('file unavailable') },
      () => new Promise(() => {})
    )).rejects.toThrow('file unavailable')
  })
})

describe('documentKey', () => {
  it('keeps ids that contain path characters inside one segment', () => {
    // 不编码的话 monaco 会把 `a/b:c` 解析成 host `a` + path `/b:c`
    expect(documentKey('tool-1:output')).toBe('mica-document://tool-1%3Aoutput')
    expect(documentKey('a/b')).toBe('mica-document://a%2Fb')
    expect(documentKey('#x')).toBe('mica-document://%23x')
  })

  it('falls back to a stable default for empty ids', () => {
    expect(documentKey('')).toBe('mica-document://document')
    expect(documentKey(null)).toBe('mica-document://document')
    expect(documentKey('   ')).toBe('mica-document://document')
  })

  it('tags virtual documents distinctly from workspace paths', () => {
    expect(isDocumentKey(documentKey('x'))).toBe(true)
    expect(isDocumentKey('/Users/me/a.ts')).toBe(false)
    expect(isDocumentKey(null)).toBe(false)
  })
})

describe('planDocumentOpen', () => {
  it('creates when nothing is open', () => {
    const plan = planDocumentOpen([], 'tool-1:output')
    expect(plan.reuse).toBeNull()
    expect(plan.key).toBe('mica-document://tool-1%3Aoutput')
  })

  it('reuses the tab of the same tool call instead of creating a second model', () => {
    const existing = tabFor('tool-1:output', 'old')
    const plan = planDocumentOpen([tabFor('tool-1:input'), existing], 'tool-1:output')
    expect(plan.reuse).toBe(existing)
  })

  it('ignores tabs that have no model yet', () => {
    const loading = { path: documentKey('tool-1:output'), model: null }
    expect(planDocumentOpen([loading], 'tool-1:output').reuse).toBeNull()
  })

  it('keeps workspace files and documents apart', () => {
    const file = { path: '/tmp/a.json', model: {} }
    expect(planDocumentOpen([file], 'a.json').reuse).toBeNull()
  })
})

describe('uniqueDocumentTitle', () => {
  it('keeps the first title as is', () => {
    expect(uniqueDocumentTitle([], 'Shell 参数', documentKey('a'))).toBe('Shell 参数')
  })

  it('numbers later documents that share a title', () => {
    const tabs = [
      { path: documentKey('a'), name: 'Shell 参数' },
      { path: documentKey('b'), name: 'Shell 参数 (2)' }
    ]
    expect(uniqueDocumentTitle(tabs, 'Shell 参数', documentKey('c'))).toBe('Shell 参数 (3)')
  })

  it('ignores the tab being reopened', () => {
    const tabs = [{ path: documentKey('a'), name: 'Shell 参数' }]
    expect(uniqueDocumentTitle(tabs, 'Shell 参数', documentKey('a'))).toBe('Shell 参数')
  })

  it('falls back to a default title', () => {
    expect(uniqueDocumentTitle([], '', documentKey('a'))).toBe('预览')
  })
})

describe('editorOptionsForTab', () => {
  it('locks documents and unlocks workspace files', () => {
    // editor 是唯一实例，切页签必须把它带回可写，否则磁盘文件也编辑不了
    expect(editorOptionsForTab({ path: documentKey('a'), readOnly: true })).toEqual({
      readOnly: true
    })
    expect(editorOptionsForTab({ path: '/tmp/a.json' })).toEqual({ readOnly: false })
    expect(editorOptionsForTab(null)).toEqual({ readOnly: false })
  })
})

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('createDocumentTaskQueue', () => {
  it('waits for pending input before switching, then runs the next switch in order', async () => {
    const enqueue = createDocumentTaskQueue()
    const input = deferred()
    const events = []
    const first = enqueue(async () => {
      events.push('flush A')
      await input.promise
      events.push('show B')
    })
    const second = enqueue(() => events.push('show C'))
    await Promise.resolve()
    expect(events).toEqual(['flush A'])
    input.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['flush A', 'show B', 'show C'])
  })

  it('allows retry after a failed flush', async () => {
    const enqueue = createDocumentTaskQueue()
    await expect(
      enqueue(() => {
        throw new Error('flush failed')
      })
    ).rejects.toThrow('flush failed')
    expect(await enqueue(() => 'retried')).toBe('retried')
  })
})

function saveFixture() {
  let text = 'disk'
  let version = 1
  const model = {
    getValue: () => text,
    getAlternativeVersionId: () => version
  }
  let current = {
    path: '/notes.md',
    model,
    savedVersion: 1,
    diskVersion: 'disk-1',
    dirty: false,
    saving: false
  }
  const original = current
  const writes = []
  return {
    tab: original,
    findTab: (tab) => (current?.model === tab.model ? current : null),
    updateTab(tab, patch) {
      if (current?.model === tab.model) current = { ...current, ...patch }
    },
    async write(...args) {
      writes.push(args)
      return { version: 'disk-2' }
    },
    get current() {
      return current
    },
    replace(tab) {
      current = tab
    },
    edit(value) {
      text = value
      version += 1
      current = { ...current, dirty: true }
    },
    writes
  }
}

describe('saveDocumentTab', () => {
  it('没有未保存改动时不写盘', async () => {
    const state = saveFixture()
    expect(await saveDocumentTab(state)).toBeNull()
    expect(state.writes).toEqual([])
    expect(state.current.saving).toBe(false)
  })

  it('写入 model 正文并推进已保存版本', async () => {
    const state = saveFixture()
    state.edit('edited')
    expect(await saveDocumentTab(state)).toEqual({ dirty: false })
    expect(state.writes).toEqual([['/notes.md', 'edited', 'disk-1']])
    expect(state.current).toMatchObject({
      saving: false,
      dirty: false,
      savedVersion: 2,
      diskVersion: 'disk-2'
    })
  })

  it('写盘期间的新改动与页签字段都保留', async () => {
    const state = saveFixture()
    state.edit('first edit')
    const writing = deferred()
    const started = deferred()
    const saving = saveDocumentTab({
      ...state,
      write: async () => {
        started.resolve()
        return writing.promise
      }
    })
    await started.promise
    state.edit('second edit')
    state.replace({ ...state.current, pendingPosition: { line: 9 }, name: 'renamed' })
    writing.resolve({ version: 'disk-2' })
    expect(await saving).toEqual({ dirty: true })
    expect(state.current).toMatchObject({
      saving: false,
      dirty: true,
      savedVersion: 2,
      diskVersion: 'disk-2',
      pendingPosition: { line: 9 },
      name: 'renamed'
    })
  })

  it('写盘还没回来时重复保存直接跳过', async () => {
    const state = saveFixture()
    state.edit('pending')
    const writing = deferred()
    const started = deferred()
    const saving = saveDocumentTab({
      ...state,
      write: async () => {
        started.resolve()
        return writing.promise
      }
    })
    await started.promise
    expect(state.current.saving).toBe(true)
    expect(await saveDocumentTab(state)).toBeNull()
    writing.resolve({ version: 'disk-2' })
    await saving
    expect(state.current.saving).toBe(false)
  })
})
