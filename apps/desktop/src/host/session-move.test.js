import { describe, expect, it } from 'bun:test'
import { createSessionMover, readParentSessionId } from './session-move'

function harness(parents = {}) {
  let projects = { version: 1, groups: [{ id: 'group', name: 'Group' }], assignments: {} }
  let pins = {}
  let writes = 0
  const move = createSessionMover({
    readParent: (id) => parents[id] ?? null,
    readProjects: () => projects,
    updateProjects: (change) => {
      writes++
      projects = change(projects)
      return projects
    },
    setPin: (id, pinned) => {
      writes++
      pins = pinned ? { [id]: 1 } : {}
      return pins
    }
  })
  return { move, writes: () => writes }
}

describe('session moves', () => {
  it('reads the nested parent from both parentId and parentSessionId payloads', () => {
    expect(readParentSessionId({ parentId: 'parent-a' })).toBe('parent-a')
    expect(readParentSessionId({ parentSessionId: 'parent-b' })).toBe('parent-b')
    expect(readParentSessionId({ parentId: null, parentSessionId: undefined })).toBeNull()
    expect(readParentSessionId({})).toBeNull()
  })

  it('keeps pins local and only changes shared membership on an explicit move', () => {
    const h = harness()
    expect(h.move({ sessionId: 'root', section: 'project', groupId: 'group' }).projects.assignments.root).toBe(
      'group'
    )
    const pinned = h.move({ sessionId: 'root', section: 'pinned' })
    expect(pinned.projects.assignments.root).toBe('group')
    expect(pinned.pins.root).toBe(1)
    const unpinned = h.move({ sessionId: 'root', section: 'unpin' })
    expect(unpinned.projects.assignments.root).toBe('group')
    expect(unpinned.pins.root).toBeUndefined()
    expect(h.move({ sessionId: 'root', section: 'recent' }).projects.assignments.root).toBeUndefined()
  })

  it('rejects children in every section without changing metadata', () => {
    const h = harness({ child: 'parent' })
    for (const section of ['project', 'pinned', 'unpin', 'recent']) {
      expect(() => h.move({ sessionId: 'child', section, groupId: 'group' })).toThrow(
        'Cannot move a child session'
      )
    }
    expect(h.writes()).toBe(0)
  })

  it('assigns a draft before its first checkpoint exists', () => {
    const h = harness()
    expect(h.move({ sessionId: 'new-session', section: 'project', groupId: 'group' }).projects.assignments[
      'new-session'
    ]).toBe('group')
  })
})
