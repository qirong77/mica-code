import { describe, expect, it } from 'bun:test'
import {
  createCurrentLineBlameController,
  createLineBlameController,
  currentLineBlameText
} from './git-blame-line'

const TIME = Date.parse('2024-05-06T15:00:00')

describe('currentLineBlameText', () => {
  it('formats a committed line as an inline one-line label', () => {
    expect(
      currentLineBlameText(
        { author: 'Ann', time: TIME - 2 * 60 * 60 * 1000, summary: 'fix the parser' },
        TIME
      )
    ).toBe('Ann，2 小时前 • fix the parser')
  })

  it('does not invent a commit summary for an uncommitted line', () => {
    expect(
      currentLineBlameText(
        { uncommitted: true, summary: 'Version of a.txt from a.txt', time: TIME },
        TIME
      )
    ).toBe('未提交的更改')
  })

  it('hides missing or failed blame records', () => {
    expect(currentLineBlameText({ error: 'not a repository' }, TIME)).toBe('')
    expect(currentLineBlameText({ author: 'Ann', time: 0 }, TIME)).toBe('')
  })
})

describe('currentLineBlameText summary', () => {
  it('flattens whitespace and clips long summaries', () => {
    expect(
      currentLineBlameText(
        { author: 'Ann', time: TIME - 60_000, summary: '  first\nsecond\tthird  ' },
        TIME
      )
    ).toContain('first second third')
  })
})

describe('createCurrentLineBlameController', () => {
  it('does not paint a late result after the cursor moves', async () => {
    let line = 1
    let finish
    const model = {
      uri: { scheme: 'file' },
      getAlternativeVersionId: () => 1,
      getLineMaxColumn: () => 4,
      getLineContent: () => 'line'
    }
    const cursorListeners = []
    const decorations = {
      sets: 0,
      set() {
        this.sets += 1
      },
      clear() {}
    }
    const editor = {
      getModel: () => model,
      getPosition: () => ({ lineNumber: line }),
      createDecorationsCollection: () => decorations,
      onDidChangeCursorPosition: (listener) => {
        cursorListeners.push(listener)
        return { dispose() {} }
      },
      onDidChangeModel: () => ({ dispose() {} }),
      onDidChangeModelContent: () => ({ dispose() {} })
    }
    const controller = createCurrentLineBlameController({
      editor,
      delayMs: 0,
      getPath: () => '/repo/a.txt',
      read: () =>
        new Promise((resolve) => {
          finish = resolve
        })
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    line = 2
    cursorListeners[0]({ position: { lineNumber: line } })
    finish({ author: 'Ann', time: Date.now(), summary: 'old result' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(decorations.sets).toBe(0)
    controller.dispose()
  })
})

describe('createLineBlameController', () => {
  it('按 prepare 给的 loader 取结果，并带上当前行文本校验', async () => {
    const model = { getLineMaxColumn: () => 4, getLineContent: () => 'line' }
    const sets = []
    const editor = {
      getModel: () => model,
      getPosition: () => ({ lineNumber: 1 }),
      createDecorationsCollection: () => ({
        clear() {},
        set(values) {
          sets.push(...values)
        }
      }),
      onDidChangeCursorPosition: () => ({ dispose() {} }),
      onDidChangeModel: () => ({ dispose() {} }),
      onDidChangeModelContent: () => ({ dispose() {} })
    }
    const seen = []
    const controller = createLineBlameController({
      editor,
      delayMs: 0,
      prepare(_model, line) {
        if (line !== 1) return null
        return async (expectedText) => {
          seen.push(expectedText)
          return { author: 'Ann', time: Date.now(), summary: 'fix' }
        }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen).toEqual(['line'])
    expect(sets).toHaveLength(1)
    expect(sets[0].options.after.content).toContain('Ann')
    expect(sets[0].options.after.inlineClassName).toBe('mica-current-line-blame')
    controller.dispose()
  })
})
