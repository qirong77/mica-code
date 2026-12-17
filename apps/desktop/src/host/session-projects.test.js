import { describe, expect, it } from 'bun:test'
import {
  assignmentOf,
  clearSessionNest,
  createGroup,
  deleteGroup,
  emptyProjects,
  groupSubtreeIds,
  moveGroup,
  normalizeNesting,
  normalizeProjects,
  removeSessionNesting,
  renameGroup,
  setAssignment,
  setSessionNest
} from './session-projects'
import { decodeProjects, encodeProjects, mergeProjects } from './session-projects-sync'

describe('normalizeProjects', () => {
  it('drops malformed groups and dangling assignments', () => {
    const projects = normalizeProjects({
      groups: [
        { id: 'a', name: ' A ', parentId: null, createdAt: 1 },
        { id: 'a', name: 'dupe' },
        { id: '', name: 'blank' },
        { id: 'b', parentId: 'missing' },
        { name: 'no id' }
      ],
      assignments: { s1: 'a', s2: 'ghost', s3: 42 }
    })

    expect(projects.groups.map((group) => group.id)).toEqual(['a', 'b'])
    expect(projects.groups[0].name).toBe('A')
    expect(projects.groups[1].name).toBe('未命名分组')
    expect(projects.groups[1].parentId).toBeNull()
    expect(projects.assignments).toEqual({ s1: 'a' })
  })

  it('breaks parent cycles instead of hanging', () => {
    const projects = normalizeProjects({
      groups: [
        { id: 'a', parentId: 'b' },
        { id: 'b', parentId: 'a' }
      ]
    })
    const roots = projects.groups.filter((group) => !group.parentId)
    expect(roots).toHaveLength(1)
    expect(groupSubtreeIds(projects, roots[0].id)).toEqual(new Set(['a', 'b']))
  })

  it('returns an empty store for garbage input', () => {
    expect(normalizeProjects(null)).toEqual(emptyProjects())
    expect(normalizeProjects({ groups: 'nope' }).groups).toEqual([])
  })
})

describe('group tree edits', () => {
  it('creates nested groups and reports the subtree', () => {
    let projects = createGroup(emptyProjects(), { id: 'root', name: '根' })
    projects = createGroup(projects, { id: 'child', name: '子', parentId: 'root' })
    projects = createGroup(projects, { id: 'grand', name: '孙', parentId: 'child' })

    expect(groupSubtreeIds(projects, 'root')).toEqual(new Set(['root', 'child', 'grand']))
    expect(groupSubtreeIds(projects, 'child')).toEqual(new Set(['child', 'grand']))
  })

  it('falls back to the root when the parent is unknown', () => {
    const projects = createGroup(emptyProjects(), { id: 'x', name: 'X', parentId: 'nope' })
    expect(projects.groups[0].parentId).toBeNull()
  })

  it('renames a group and ignores empty names', () => {
    const projects = createGroup(emptyProjects(), { id: 'a', name: '旧' })
    expect(renameGroup(projects, 'a', ' 新 ').groups[0].name).toBe('新')
    expect(renameGroup(projects, 'a', '   ').groups[0].name).toBe('旧')
  })

  it('deletes the whole subtree and releases its sessions', () => {
    let projects = createGroup(emptyProjects(), { id: 'root', name: '根' })
    projects = createGroup(projects, { id: 'child', name: '子', parentId: 'root' })
    projects = setAssignment(projects, 's1', 'root')
    projects = setAssignment(projects, 's2', 'child')
    projects = setAssignment(projects, 's3', null)

    const after = deleteGroup(projects, 'root')
    expect(after.groups).toEqual([])
    expect(after.assignments).toEqual({})
    expect(assignmentOf(after, 's1')).toBeNull()
  })

  it('assigns a session to one group at a time', () => {
    let projects = createGroup(emptyProjects(), { id: 'a', name: 'A' })
    projects = createGroup(projects, { id: 'b', name: 'B' })
    projects = setAssignment(projects, 's1', 'a')
    expect(assignmentOf(projects, 's1')).toBe('a')
    projects = setAssignment(projects, 's1', 'b')
    expect(assignmentOf(projects, 's1')).toBe('b')
    projects = setAssignment(projects, 's1', null)
    expect(assignmentOf(projects, 's1')).toBeNull()
    expect(setAssignment(projects, 's1', 'ghost').assignments).toEqual({})
  })

  it('reparents a group when dragging it into another group', () => {
    let projects = createGroup(emptyProjects(), { id: 'a', name: 'A' })
    projects = createGroup(projects, { id: 'b', name: 'B' })
    projects = createGroup(projects, { id: 'c', name: 'C', parentId: 'b' })

    const nested = moveGroup(projects, 'a', 'c')
    expect(nested.groups.find((group) => group.id === 'a').parentId).toBe('c')
    // 回到根
    const rooted = moveGroup(nested, 'a', null)
    expect(rooted.groups.find((group) => group.id === 'a').parentId).toBeNull()
    // 悬空父级 / 自己 / 自己的后代 / 无变化都不动
    expect(moveGroup(projects, 'a', 'ghost')).toEqual(projects)
    expect(moveGroup(projects, 'b', 'b')).toEqual(projects)
    expect(moveGroup(projects, 'b', 'c')).toEqual(projects)
    expect(moveGroup(projects, 'c', 'b')).toEqual(projects)
  })
})

describe('group ordering', () => {
  const projects = normalizeProjects({
    groups: [
      { id: 'a' },
      { id: 'b' },
      { id: 'child', parentId: 'a' },
      { id: 'other', parentId: 'a' }
    ],
    assignments: { session: 'child' }
  })
  it('persists root and nested sibling order without changing assignments', () => {
    const reordered = moveGroup(projects, 'b', null, { targetId: 'a', position: 'before' })
    expect(
      normalizeProjects(JSON.parse(JSON.stringify(reordered))).groups.map((g) => g.id)
    ).toEqual(['b', 'a', 'child', 'other'])
    const nested = moveGroup(projects, 'child', 'a', { targetId: 'other', position: 'after' })
    expect(nested.groups.map((g) => g.id)).toEqual(['a', 'b', 'other', 'child'])
    expect(nested.assignments).toEqual(projects.assignments)
    expect(projects.groups.map((g) => g.id)).toEqual(['a', 'b', 'child', 'other'])
  })
  it('moves across parents at the requested position and preserves the subtree', () => {
    const result = moveGroup(projects, 'a', 'b')
    const moved = moveGroup(result, 'a', null, { targetId: 'b', position: 'after' })
    expect(moved.groups.map((g) => g.id)).toEqual(['b', 'a', 'child', 'other'])
    expect(moved.groups.find((g) => g.id === 'child').parentId).toBe('a')
  })
  it('rejects descendants, missing targets, and mismatched parents', () => {
    for (const [parent, target] of [
      ['a', 'child'],
      [null, 'missing'],
      [null, 'child'],
      [null, 'a']
    ]) {
      expect(moveGroup(projects, 'a', parent, { targetId: target, position: 'before' })).toEqual(
        projects
      )
    }
  })
})

describe('sidebar session nesting', () => {
  it('keeps valid nesting and drops malformed or cyclic entries', () => {
    const projects = normalizeProjects({
      groups: [],
      assignments: {},
      nesting: { child: 'parent', bad: '../escape', self: 'self', a: 'b', b: 'a' }
    })
    expect(projects.nesting.child).toBe('parent')
    expect(projects.nesting.bad).toBeUndefined()
    expect(projects.nesting.self).toBeUndefined()
    // a ↔ b 的环断掉一条，不留下成环的两条边
    expect(Object.keys(projects.nesting).filter((id) => id === 'a' || id === 'b')).toHaveLength(1)
    expect(normalizeNesting({ x: 'y', y: 'z' })).toEqual({ x: 'y', y: 'z' })
  })

  it('sets, rejects cycles, clears and cleans nesting when a session is removed', () => {
    let projects = setSessionNest(emptyProjects(), 'child', 'parent')
    expect(projects.nesting).toEqual({ child: 'parent' })
    // 自指 / 成环 / 无变化都原样返回
    expect(setSessionNest(projects, 'child', 'child').nesting).toEqual({ child: 'parent' })
    expect(setSessionNest(projects, 'parent', 'child').nesting).toEqual({ child: 'parent' })
    expect(setSessionNest(projects, 'child', 'parent').nesting).toEqual({ child: 'parent' })
    expect(clearSessionNest(projects, 'child').nesting).toEqual({})
    // 删除父会话：挂在它下面的会话一并摘掉，别的嵌套链保留
    const after = removeSessionNesting(
      { ...projects, nesting: { a: 'p', b: 'a', c: 'p' } },
      'p'
    )
    expect(after.nesting).toEqual({ b: 'a' })
  })

  it('round-trips nesting through the cloud document and merges one-sided edits', () => {
    const base = encodeProjects(emptyProjects(), {})
    const local = encodeProjects(setSessionNest(emptyProjects(), 'child-1', 'parent'), {})
    expect(decodeProjects(local).nesting).toEqual({ 'child-1': 'parent' })
    expect(decodeProjects(base).nesting).toEqual({})

    const remote = encodeProjects(setSessionNest(emptyProjects(), 'child-2', 'parent'), {})
    const merged = mergeProjects(base, local, remote)
    expect(decodeProjects(merged.bytes).nesting).toEqual({
      'child-1': 'parent',
      'child-2': 'parent'
    })
  })
})
