import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import {
  emptyFileHistory,
  fileHistoryStep,
  fileHistoryVerb,
  isUndoableEntry,
  peekFileHistory,
  recordFileHistory,
  stepFileHistory
} from './file-history'

const rename = { kind: 'rename', from: '/w/a.ts', to: '/w/b.ts' }
const move = { kind: 'move', from: '/w/a.ts', to: '/w/src/a.ts' }
const create = { kind: 'create', path: '/w/new.ts', type: 'file' }
const order = { kind: 'order', directory: '/w', before: ['a.ts', 'b.ts'], after: ['b.ts', 'a.ts'] }

describe('file history stack', () => {
  it('keeps new operations in order and drops the redo stack on a new record', () => {
    let history = recordFileHistory(emptyFileHistory(), rename)
    history = recordFileHistory(history, move)
    expect(peekFileHistory(history, 'undo')).toEqual(move)
    expect(peekFileHistory(history, 'redo')).toBeNull()

    const undone = stepFileHistory(history, 'undo')
    expect(peekFileHistory(undone, 'redo')).toEqual(move)

    const afterNewRecord = recordFileHistory(undone, create)
    expect(afterNewRecord.future).toEqual([])
    expect(peekFileHistory(afterNewRecord, 'undo')).toEqual(create)
  })

  it('walks back and forth without losing the other stack', () => {
    let history = recordFileHistory(emptyFileHistory(), rename)
    history = recordFileHistory(history, create)

    history = stepFileHistory(history, 'undo')
    history = stepFileHistory(history, 'undo')
    expect(history.past).toEqual([])
    // 重做按撤销的倒序回放：最先撤销的那条排在重做栈底
    expect(history.future).toEqual([create, rename])
    // 栈空时什么也不做
    // 栈空时原样返回
    expect(stepFileHistory(history, 'undo')).toBe(history)

    history = stepFileHistory(history, 'redo')
    expect(history.past).toEqual([rename])
    expect(history.future).toEqual([create])
  })

  it('caps the undo stack and keeps the newest entries', () => {
    let history = emptyFileHistory()
    for (let index = 0; index < 5; index += 1) {
      history = recordFileHistory(history, { kind: 'create', path: `/w/${index}.ts` }, 3)
    }
    expect(history.past.map((entry) => entry.path)).toEqual(['/w/2.ts', '/w/3.ts', '/w/4.ts'])
  })
})

describe('file history step mapping', () => {
  it('swaps the two sides of a rename or a move', () => {
    expect(fileHistoryStep(rename, 'undo')).toEqual({
      kind: 'rename',
      from: '/w/b.ts',
      to: '/w/a.ts'
    })
    expect(fileHistoryStep(rename, 'redo')).toEqual({
      kind: 'rename',
      from: '/w/a.ts',
      to: '/w/b.ts'
    })
    expect(fileHistoryStep(move, 'undo')).toEqual({
      kind: 'move',
      from: '/w/src/a.ts',
      to: '/w/a.ts'
    })
    expect(fileHistoryStep(move, 'redo')).toEqual({
      kind: 'move',
      from: '/w/a.ts',
      to: '/w/src/a.ts'
    })
  })

  it('removes a created entry on undo and re-creates it on redo', () => {
    expect(fileHistoryStep(create, 'undo')).toEqual({
      kind: 'create',
      path: '/w/new.ts',
      type: 'file',
      remove: true
    })
    expect(fileHistoryStep(create, 'redo')).toEqual({
      kind: 'create',
      path: '/w/new.ts',
      type: 'file',
      remove: false
    })
  })

  it('restores the previous sibling order on undo', () => {
    expect(fileHistoryStep(order, 'undo')).toEqual({
      kind: 'order',
      directory: '/w',
      names: ['a.ts', 'b.ts']
    })
    expect(fileHistoryStep(order, 'redo')).toEqual({
      kind: 'order',
      directory: '/w',
      names: ['b.ts', 'a.ts']
    })
  })

  it('names the operations for the menu', () => {
    expect(fileHistoryVerb(rename)).toBe('重命名')
    expect(fileHistoryVerb(move)).toBe('移动')
    expect(fileHistoryVerb(create)).toBe('新建')
    expect(fileHistoryVerb(order)).toBe('排序')
    expect(fileHistoryVerb(null)).toBe('操作')
    expect(fileHistoryStep({ kind: 'unknown' }, 'undo')).toBeNull()
  })

  it('keeps a barrier in front of operations that cannot be undone', () => {
    const remove = { kind: 'blocked', action: 'delete' }
    const copy = { kind: 'blocked', action: 'duplicate' }
    expect(fileHistoryVerb(remove)).toBe('删除')
    expect(fileHistoryVerb(copy)).toBe('创建副本')
    expect(isUndoableEntry(remove)).toBe(false)
    expect(isUndoableEntry(copy)).toBe(false)
    expect(isUndoableEntry(rename)).toBe(true)
    expect(isUndoableEntry(null)).toBe(false)
    expect(fileHistoryStep(remove, 'undo')).toEqual({ kind: 'blocked', action: 'delete' })

    // 屏障压在栈顶：执行侧看到它就不再往下翻，更早的重命名不会被误伤
    let history = recordFileHistory(emptyFileHistory(), rename)
    history = recordFileHistory(history, remove)
    expect(peekFileHistory(history, 'undo')).toEqual(remove)
    expect(isUndoableEntry(peekFileHistory(history, 'undo'))).toBe(false)
  })
})

// 执行侧：从 FilesView 里切出 runFileHistoryStep 这一段真源码，用替身喂它的依赖，
// 核对「撤销一条记录到底调了哪些文件操作、栈什么时候才挪」。
const source = readFileSync(new URL('./FilesView.jsx', import.meta.url), 'utf8')
const stepSource = source.slice(
  source.indexOf('  const runFileHistoryStep = useCallback('),
  source.indexOf('  const cancelEntryEdit = useCallback(')
)

function executor(entries) {
  const calls = []
  const messages = []
  const fileHistoryRef = {
    current: entries.reduce(
      (history, entry) => recordFileHistory(history, entry),
      emptyFileHistory()
    )
  }
  const context = {
    useCallback: (callback) => callback,
    fileHistoryRef,
    peekFileHistory,
    stepFileHistory,
    fileHistoryStep,
    fileHistoryVerb,
    dirOf: (path) => path.split('/').slice(0, -1).join('/') || '/',
    fileName: (path) => path.split('/').at(-1),
    applyDirectoryOrder: async (directory, names) => {
      calls.push(['order', directory, names])
      if (directory === '/fail') throw new Error('排序失败')
    },
    closeTabsUnder: async (path) => {
      calls.push(['close', path])
      return path !== '/w/locked.ts' && path !== '/w/done.ts'
    },
    relocateEntry: async (from, to) => {
      calls.push(['relocate', from, to])
      if (from === '/w/ghost2.ts') throw new Error('文件不存在')
    },
    refreshAfterFileChange: async (directories, expand) => {
      calls.push(['refresh', ...directories, expand])
    },
    setSelectedTreePath: (path) => calls.push(['select', path]),
    focusTreePath: (path) => calls.push(['focus', path]),
    setFileHistory: (next) => {
      fileHistoryRef.current = next
    },
    showMessage: (text, transient, error) => messages.push({ text, transient, error }),
    // 撤销新建要真的动文件：这里只核对调的是哪两个 IPC、参数对不对
    window: {
      mica: {
        files: {
          delete: async (path) => calls.push(['delete', path]),
          create: async (directory, name, type) => {
            calls.push(['create', directory, name, type])
            return { path: `${directory}/${name}` }
          }
        }
      }
    }
  }
  return {
    run: runInNewContext(`${stepSource}\nrunFileHistoryStep`, context),
    calls,
    messages,
    fileHistoryRef
  }
}

describe('file history execution', () => {
  it('undoes a rename, refreshes both parents and moves the record to the redo stack', async () => {
    const flow = executor([rename])
    expect(await flow.run('undo')).toBe(true)
    expect(flow.calls).toEqual([
      ['close', '/w/b.ts'],
      ['relocate', '/w/b.ts', '/w/a.ts'],
      ['refresh', '/w', '/w', '/w'],
      ['select', '/w/a.ts'],
      ['focus', '/w/a.ts']
    ])
    expect(flow.fileHistoryRef.current.past).toEqual([])
    expect(peekFileHistory(flow.fileHistoryRef.current, 'redo')).toEqual(rename)
    expect(flow.messages.at(-1)).toMatchObject({ text: '已撤销重命名', transient: true })
  })

  it('re-creates a file that a create record originally made', async () => {
    const flow = executor([create])
    flow.calls.length = 0
    expect(await flow.run('undo')).toBe(true)
    expect(flow.calls).toEqual([
      ['close', '/w/new.ts'],
      ['delete', '/w/new.ts'],
      ['refresh', '/w', '/w']
    ])
    expect(flow.messages.at(-1).text).toBe('已撤销新建')
  })

  it('stops on a blocked record instead of undoing something older', async () => {
    const flow = executor([rename, { kind: 'blocked', action: 'delete' }])
    expect(await flow.run('undo')).toBe(false)
    expect(flow.calls).toEqual([])
    expect(flow.messages.at(-1)).toMatchObject({ error: true })
    expect(flow.messages.at(-1).text).toContain('删除')
    expect(peekFileHistory(flow.fileHistoryRef.current, 'undo')).toEqual({
      kind: 'blocked',
      action: 'delete'
    })
  })

  it('keeps the record on the stack when the operation fails or the tabs must stay', async () => {
    const failed = executor([{ kind: 'rename', from: '/w/ghost.ts', to: '/w/ghost2.ts' }])
    expect(await failed.run('undo')).toBe(false)
    expect(failed.messages.at(-1).text).toContain('撤销失败')
    expect(peekFileHistory(failed.fileHistoryRef.current, 'undo')).toMatchObject({
      from: '/w/ghost.ts'
    })

    const dirty = executor([{ kind: 'rename', from: '/w/locked.ts', to: '/w/done.ts' }])
    expect(await dirty.run('undo')).toBe(false)
    // 撤销这条重命名要先关掉 /w/done.ts 那一侧的页签；有未保存的改动就停在原地
    expect(dirty.calls).toEqual([['close', '/w/done.ts']])
    expect(peekFileHistory(dirty.fileHistoryRef.current, 'undo')).toMatchObject({
      to: '/w/done.ts'
    })
  })

  it('replays a sibling order through the same path as a redo', async () => {
    const flow = executor([order])
    await flow.run('undo')
    await flow.run('redo')
    expect(flow.calls).toEqual([
      ['order', '/w', ['a.ts', 'b.ts']],
      ['order', '/w', ['b.ts', 'a.ts']]
    ])
  })
})
