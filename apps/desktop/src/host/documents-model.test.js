import { describe, expect, it } from 'bun:test'
import {
  documentTitle,
  isDocumentFileName,
  nextDocumentFileName,
  normalizeDocumentFileName,
  orderDocuments
} from './documents-model'

describe('document file names', () => {
  it('treats a bare title as markdown and keeps a given extension', () => {
    expect(normalizeDocumentFileName(' 购物清单 ')).toBe('购物清单.md')
    expect(normalizeDocumentFileName('todo.txt')).toBe('todo.txt')
    // 名字里的路径分隔符不能把文件写到目录之外
    expect(normalizeDocumentFileName('../../etc/passwd')).toBe('etc passwd.md')
    expect(normalizeDocumentFileName('...')).toBe('')
    expect(normalizeDocumentFileName(null)).toBe('')
  })

  it('shows the name without its extension', () => {
    expect(documentTitle('未命名.md')).toBe('未命名')
    expect(documentTitle('notes.markdown')).toBe('notes')
    expect(documentTitle('README')).toBe('README')
  })

  it('only accepts plain text files inside the documents directory', () => {
    expect(isDocumentFileName('note.md')).toBe(true)
    expect(isDocumentFileName('note.txt')).toBe(true)
    expect(isDocumentFileName('note.pdf')).toBe(false)
    expect(isDocumentFileName('.hidden.md')).toBe(false)
    expect(isDocumentFileName('nested/note.md')).toBe(false)
    expect(isDocumentFileName('')).toBe(false)
  })

  it('numbers duplicate titles instead of overwriting them', () => {
    expect(nextDocumentFileName([])).toBe('未命名.md')
    expect(nextDocumentFileName(['未命名.md'])).toBe('未命名 2.md')
    expect(nextDocumentFileName(['未命名.md', '未命名 2.md'])).toBe('未命名 3.md')
    // 大小写不同也算同一个名字（macOS 默认文件系统不区分大小写）
    expect(nextDocumentFileName(['TODO.md'], 'todo')).toBe('todo 2.md')
    expect(nextDocumentFileName(['笔记.txt'], documentTitle('笔记.txt'), '.txt')).toBe('笔记 2.txt')
  })
})

describe('document order', () => {
  const files = [
    { id: 'a.md', updatedAt: 10 },
    { id: 'b.md', updatedAt: 30 },
    { id: 'c.md', updatedAt: 20 }
  ]

  it('follows the stored order and drops entries for deleted files', () => {
    expect(orderDocuments(files, ['c.md', 'gone.md', 'a.md']).map((file) => file.id)).toEqual([
      'c.md',
      'a.md',
      'b.md'
    ])
  })

  it('appends files the order does not know about, newest first', () => {
    expect(orderDocuments(files, []).map((file) => file.id)).toEqual(['b.md', 'c.md', 'a.md'])
    expect(orderDocuments(files, null).map((file) => file.id)).toEqual(['b.md', 'c.md', 'a.md'])
  })

  it('does not repeat a file listed twice in a stale order file', () => {
    expect(orderDocuments(files, ['a.md', 'a.md']).map((file) => file.id)).toEqual([
      'a.md',
      'b.md',
      'c.md'
    ])
  })
})
