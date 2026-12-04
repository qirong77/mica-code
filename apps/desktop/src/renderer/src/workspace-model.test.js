import { describe, expect, it } from 'bun:test'
import {
  findActiveWorkspace,
  rankWorkspaceMatches,
  workspaceDraftError,
  workspaceDraftFrom,
  workspaceMeta,
  workspacePathsSummary,
  workspacePayload,
  workspacePrimaryPath
} from './workspace-model'

const ws = (overrides = {}) => ({
  id: 'ws_1',
  name: '两个仓库',
  paths: ['/repo/one', '/repo/two'],
  prompt: '',
  readProjectInstructions: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...overrides
})

describe('workspace binding', () => {
  it('binds a session by its primary directory only', () => {
    expect(workspacePrimaryPath(ws())).toBe('/repo/one')
    expect(findActiveWorkspace([ws()], '/repo/one/')?.id).toBe('ws_1')
    expect(findActiveWorkspace([ws()], '/repo/two')).toBeNull()
    expect(findActiveWorkspace([ws()], '')).toBeNull()
  })
})

describe('workspace rows', () => {
  it('summarizes paths and secondary facts', () => {
    expect(workspacePathsSummary(ws())).toBe('/repo/one · /repo/two')
    expect(workspacePathsSummary(ws({ paths: ['/a', '/b', '/c'] }))).toBe('/a · /b · +1')
    expect(workspaceMeta(ws())).toBe('2 个目录')
    expect(workspaceMeta(ws({ prompt: '看看这两个仓库' }))).toBe('2 个目录 · 有默认 prompt')
  })

  it('ranks name hits above path hits and keeps recency otherwise', () => {
    const older = ws({ id: 'old', name: '旧', updatedAt: '2026-01-01T00:00:00.000Z' })
    const newer = ws({ id: 'new', name: '新', updatedAt: '2026-03-01T00:00:00.000Z' })
    expect(rankWorkspaceMatches([older, newer], '').map((item) => item.id)).toEqual(['new', 'old'])
    const byName = ws({ id: 'named', name: 'mica', paths: ['/x'] })
    const byPath = ws({ id: 'pathed', name: '别的', paths: ['/Users/qi/mica'] })
    expect(rankWorkspaceMatches([byPath, byName], 'mica').map((item) => item.id)).toEqual([
      'named',
      'pathed'
    ])
    expect(rankWorkspaceMatches([byPath, byName], 'nothing')).toEqual([])
  })
})

describe('workspace editor draft', () => {
  it('starts a new workspace from the current directory with AGENT.md off', () => {
    expect(workspaceDraftFrom(null, { fallbackPath: '/repo/one/' })).toEqual({
      id: '',
      name: '',
      paths: ['/repo/one'],
      prompt: '',
      readProjectInstructions: false
    })
  })

  it('keeps an existing workspace intact', () => {
    const draft = workspaceDraftFrom(ws({ prompt: 'hi', readProjectInstructions: true }))
    expect(draft.paths).toEqual(['/repo/one', '/repo/two'])
    expect(draft.readProjectInstructions).toBe(true)
    expect(workspacePayload(draft)).toEqual({
      id: 'ws_1',
      name: '两个仓库',
      paths: ['/repo/one', '/repo/two'],
      prompt: 'hi',
      readProjectInstructions: true
    })
  })

  it('blocks empty names and empty path lists only', () => {
    expect(workspaceDraftError(workspaceDraftFrom(ws()))).toBe('')
    expect(workspaceDraftError({ name: ' ', paths: ['/a'] })).toBe('给这个工作区起个名字')
    expect(workspaceDraftError({ name: 'x', paths: ['  '] })).toBe('至少填写一个目录')
    // 其余规则（绝对路径、上限、主目录冲突）由宿主判定，界面不抢答
    expect(workspaceDraftError({ name: 'x', paths: ['relative'] })).toBe('')
  })
})
