import { describe, expect, it } from 'bun:test'
import { composerDropText, droppedFilePaths, fileUrlsFromUriList } from './composer-drop'

const file = (name, type = '') => ({ name, type })

describe('fileUrlsFromUriList', () => {
  it('keeps file URLs, decodes them and ignores everything else', () => {
    const list = ['# comment', 'https://example.com/a', 'file:///tmp/%E7%AC%94%E8%AE%B0.md'].join(
      '\n'
    )
    expect(fileUrlsFromUriList(list)).toEqual(['/tmp/笔记.md'])
  })
})

describe('droppedFilePaths', () => {
  it('uses the shell bridge when it can resolve a path', () => {
    const files = [file('a.md'), file('b.png')]
    const paths = droppedFilePaths({
      files,
      resolve: (entry) => `/Users/me/${entry.name}`
    })
    expect(paths).toEqual(['/Users/me/a.md', '/Users/me/b.png'])
  })

  it('falls back to text/uri-list by file name when the bridge is missing', () => {
    const paths = droppedFilePaths({
      files: [file('笔记.md'), file('missing.md')],
      uriList: 'file:///Users/me/Documents/%E7%AC%94%E8%AE%B0.md'
    })
    expect(paths).toEqual(['/Users/me/Documents/笔记.md', ''])
  })

  it('never guesses: an unresolvable file stays empty', () => {
    expect(droppedFilePaths({ files: [file('a.md')], uriList: '' })).toEqual([''])
    expect(droppedFilePaths({ files: [file('a.md')], resolve: () => '' })).toEqual([''])
    expect(
      droppedFilePaths({
        files: [file('a.md')],
        resolve: () => {
          throw new Error('no bridge')
        }
      })
    ).toEqual([''])
  })

  it('matches uri-list entries one by one, not to the same file twice', () => {
    const paths = droppedFilePaths({
      files: [file('note.md'), file('note.md')],
      uriList: 'file:///a/note.md\nfile:///b/note.md'
    })
    expect(paths).toEqual(['/a/note.md', '/b/note.md'])
  })
})

describe('composerDropText', () => {
  it('wraps images and leaves other files as plain paths', () => {
    expect(
      composerDropText(
        [file('a.png', 'image/png'), file('b.md', 'text/markdown')],
        ['/tmp/a.png', '/tmp/b.md']
      )
    ).toBe('[Image](/tmp/a.png) /tmp/b.md')
  })

  it('skips entries without a path', () => {
    expect(composerDropText([file('a.md')], [''])).toBe('')
  })
})
