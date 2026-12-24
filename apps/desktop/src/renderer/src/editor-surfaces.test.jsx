import { expect, mock, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildGitDecorations } from './git-decorations'

mock.module('virtual:file-icon-assets', () => ({ default: {} }))
const { FileExplorerTree } = await import('./FileExplorerTree')
const { sourceControlNavigation } = await import('./FileSidePanels')

test('未保存标记与同一行的 Git 状态独立，保存后保留 Git 提示', () => {
  const file = { path: '/repo/a.js', type: 'file', name: 'a.js' }
  const git = buildGitDecorations({ files: [{ path: 'a.js', status: 'modified' }] })
  const tree = (paths) => renderToStaticMarkup(
    <FileExplorerTree
      tree={{ root: '/repo', children: [file] }}
      gitRoot="/repo"
      gitDecorations={git}
      dirtyPaths={new Set(paths)}
    />
  )
  expect(tree([file.path])).toContain('aria-label="a.js, Unsaved, Git Modified"')
  expect(tree(['/other/a.js'])).toContain('aria-label="a.js, Git Modified"')
  expect(tree([])).not.toContain('Unsaved')
})

test('同一路径分别按暂存区和工作区导航，组内不循环，刷新不串组', () => {
  const staged = { path: 'a', code: 'A ' }
  const both = { path: 'b', code: 'MM' }
  const untracked = { path: 'c', code: '??' }
  const files = [staged, both, untracked]
  const selection = { path: 'b', section: 'staged', base: { mode: 'staged' } }
  const index = sourceControlNavigation(files, selection)
  expect(index.current).toEqual({ ...selection, ...both })
  expect(index.position).toBe('2 / 2')
  expect(index.previous).toBe(staged)
  expect(index.next).toBeUndefined()
  const worktree = sourceControlNavigation(files, { path: 'b', section: 'changes' })
  expect(worktree.previous).toBeUndefined()
  expect(worktree.next).toBe(untracked)
  expect(worktree.position).toBe('1 / 2')
  expect(sourceControlNavigation([{ path: 'b', code: ' M' }], selection)).toEqual({})
})
