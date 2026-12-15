import { setAssignment } from './session-projects'

/** 页面传 `parentId`，云端/旧调用方传 `parentSessionId`；统一成云端字段名。 */
export function readParentSessionId(payload = {}) {
  return payload.parentSessionId !== undefined
    ? payload.parentSessionId
    : (payload.parentId ?? null)
}

/** Check the persisted parent before changing either sidebar metadata file. */
export function createSessionMover({ readParent, readProjects, updateProjects, setPin }) {
  return ({ sessionId, section, groupId } = {}) => {
    const parent = readParent(sessionId)
    if (parent?.then) return parent.then(move)
    return move(parent)

    function move(parentId) {
      // Drafts have no persisted parent and may be assigned before the first turn.
      if (parentId) throw new Error('Cannot move a child session')

      if (section === 'pinned' || section === 'unpin') {
        return { pins: setPin(sessionId, section === 'pinned'), projects: readProjects() }
      }
      if (section !== 'project' && section !== 'recent') throw new Error('Invalid session section')
      const projects = updateProjects((current) => {
        if (section === 'project' && !current.groups.some((group) => group.id === groupId)) {
          throw new Error('目标分组已不存在，请刷新后重试')
        }
        return setAssignment(current, sessionId, section === 'project' ? groupId : null)
      })
      return { pins: setPin(sessionId, false), projects }
    }
  }
}
