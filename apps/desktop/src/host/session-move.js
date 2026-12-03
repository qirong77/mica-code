import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { setAssignment } from './session-projects'
import { HEAD_BYTES, readTopLevelString } from './session-file-head'

/** A session file grown past the head buffer is still a closed JSON object. */
function endsAsClosedObject(fd, size) {
  const tail = Buffer.alloc(1)
  readSync(fd, tail, 0, 1, size - 1)
  return '}\n\r\t '.includes(tail.toString('utf8'))
}

/**
 * The persisted `parentSessionId`, or null for a root session.
 *
 * Sessions reach 52MB, so only files that fit the head buffer are parsed whole.
 * Larger ones are read through their head (the writer keeps this field before
 * `snapshot`) plus a cheap corruption check instead of a full JSON.parse.
 */
function readParentSessionId(file) {
  let fd
  try {
    // Do not follow a session filename that points outside the session directory.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    // A new draft can receive a session id before its first snapshot is saved.
    if (error.code === 'ENOENT') return null
    throw new Error('Cannot read session file')
  }
  try {
    const size = fstatSync(fd).size
    const length = Math.min(size, HEAD_BYTES)
    const buffer = Buffer.alloc(length)
    const head = buffer.toString('utf8', 0, readSync(fd, buffer, 0, length, 0))
    if (length < size) {
      if (!endsAsClosedObject(fd, size)) throw new Error('Cannot read session file')
      return readTopLevelString(head, 'parentSessionId')
    }
    let raw
    try {
      raw = JSON.parse(head)
    } catch {
      throw new Error('Cannot read session file')
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('Invalid session file')
    if (raw.parentSessionId != null && typeof raw.parentSessionId !== 'string') {
      throw new Error('Invalid session file')
    }
    return typeof raw.parentSessionId === 'string' ? raw.parentSessionId.trim() || null : null
  } finally {
    closeSync(fd)
  }
}

/** Check the persisted parent before changing either sidebar metadata file. */
export function createSessionMover({ sessionFile, readParent, readProjects, updateProjects, setPin }) {
  return ({ sessionId, section, groupId } = {}) => {
    const parent = readParent ? readParent(sessionId) : (() => {
      const file = sessionFile(sessionId)
      if (!file) throw new Error('Invalid session id')
      return readParentSessionId(file)
    })()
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
