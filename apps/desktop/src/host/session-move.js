import { clearSessionNest, setAssignment } from './session-projects'

/** 页面传 `parentId`，云端/旧调用方传 `parentSessionId`；统一成云端字段名。 */
export function readParentSessionId(payload = {}) {
  return payload.parentSessionId !== undefined
    ? payload.parentSessionId
    : (payload.parentId ?? null)
}

/**
 * 侧栏列表里的行已经带着 parentSessionId（云端列表投影里就有）。
 * 命中时直接用，不必为了一次拖动再下载整条会话详情。返回 undefined 表示列表里没有这一条。
 */
export function parentSessionIdFromRows(rows, sessionId) {
  const row = Array.isArray(rows) ? rows.find((candidate) => candidate?.id === sessionId) : undefined
  if (!row) return undefined
  return row.parentSessionId ?? null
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
        return {
          pins: setPin(sessionId, section === 'pinned'),
          projects: updateProjects((current) => clearSessionNest(current, sessionId))
        }
      }
      if (section !== 'project' && section !== 'recent') throw new Error('Invalid session section')
      const projects = updateProjects((current) => {
        if (section === 'project' && !current.groups.some((group) => group.id === groupId)) {
          throw new Error('目标分组已不存在，请刷新后重试')
        }
        // 普通嵌套只在本分区内有效：会话被拖到别的分区 / 分组时，顺便把它的嵌套父级摘掉。
        return clearSessionNest(
          setAssignment(current, sessionId, section === 'project' ? groupId : null),
          sessionId
        )
      })
      return { pins: setPin(sessionId, false), projects }
    }
  }
}
