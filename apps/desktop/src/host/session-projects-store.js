import { constants, closeSync, fstatSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isRecord } from '@packages/mica-common/guards.js'
import { acquireProcessLock } from '@packages/mica-common/processLock.js'
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js'
import {
  emptyProjects,
  isProjectEntryId,
  normalizeProjects,
  PROJECTS_VERSION,
  removeSessionNesting,
  setAssignment,
  setSessionNest
} from './session-projects.js'
import { stripSessionFromSort } from './session-delete.js'
import {
  decodeProjects,
  encodeProjects,
  mergeProjects,
  normalizeOrder,
  PROJECTS_SYNC_KEY
} from './session-projects-sync.js'

const LOCAL_SECTIONS = ['pinned', 'sessions', 'recent']
const isProjectSection = (section) =>
  typeof section === 'string' &&
  section.startsWith('project:') &&
  isProjectEntryId(section.slice(8))
const validSection = (section) => LOCAL_SECTIONS.includes(section) || isProjectSection(section)
const fileLimit = 2 * 1024 * 1024
const json = (value) => `${JSON.stringify(value, null, 2)}\n`

function readJson(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > fileLimit)
      throw new Error('Projects 文件不可读或超过大小上限')
    const raw = JSON.parse(readFileSync(fd, 'utf8'))
    if (!isRecord(raw)) throw new Error('Projects 文件内容无效')
    return raw
  } finally {
    closeSync(fd)
  }
}

// Reordering visible rows shouldn't drop the position of a local pin or one not persisted yet.
function reorderVisible(prior, visible) {
  const visibleIds = new Set(visible)
  let index = 0
  const next = prior.map((id) => (visibleIds.has(id) ? visible[index++] : id))
  return [...next, ...visible.slice(index)]
}

/** Keep the existing desktop files as the only local source of truth. */
export function createSessionProjectsStore({ directory, changed = () => {} }) {
  const projectsFile = () => join(directory(), 'session-projects.json')
  const sortFile = () => join(directory(), 'session-sort.json')

  function readProjects() {
    const raw = readJson(projectsFile())
    if (
      raw &&
      (raw.version !== PROJECTS_VERSION || !Array.isArray(raw.groups) || !isRecord(raw.assignments))
    ) {
      throw new Error('Projects 文件格式无效或不再支持')
    }
    return raw ? normalizeProjects(raw) : null
  }

  function readSort() {
    const raw = readJson(sortFile()) ?? {}
    return Object.fromEntries([
      ...LOCAL_SECTIONS.map((key) => [key, normalizeOrder(raw[key])]),
      ...Object.entries(raw)
        .filter(([key]) => isProjectSection(key))
        .map(([key, ids]) => [key, normalizeOrder(ids)])
    ])
  }

  function writeIfChanged(file, before, next) {
    if (next === null) {
      if (before === null) return false
      unlinkSync(file)
      return true
    }
    const text = json(next)
    if (text === json(before)) return false
    if (Buffer.byteLength(text) > fileLimit) throw new Error('Projects 文件超过大小上限')
    writeTextFileAtomic(file, text)
    return true
  }

  function edit(update, busy) {
    const release = acquireProcessLock(projectsFile())
    if (!release) return busy()
    let modified = false
    try {
      const prior = { projects: readProjects(), sort: readSort() }
      const next = update(prior)
      if (!next) return false
      if (Object.hasOwn(next, 'projects'))
        modified = writeIfChanged(projectsFile(), prior.projects, next.projects)
      if (Object.hasOwn(next, 'sort'))
        modified = writeIfChanged(sortFile(), prior.sort, next.sort) || modified
      return { ...prior, ...next }
    } finally {
      release()
      if (modified) changed()
    }
  }

  const busy = () => {
    throw new Error('Projects 正在另一个进程中更新，请重试')
  }
  const exportOf = ({ projects, sort }) => (projects ? encodeProjects(projects, sort) : null)
  const readLocked = () => {
    const release = acquireProcessLock(projectsFile())
    if (!release) return busy()
    try {
      return exportOf({ projects: readProjects(), sort: readSort() })
    } finally {
      release()
    }
  }
  const document = {
    read: readLocked,
    replace(bytes, expectedHash) {
      return Boolean(
        edit(
          (prior) => {
            const current = exportOf(prior)
            const hash = current ? createHash('sha256').update(current).digest('hex') : null
            if (hash !== expectedHash) return null
            if (bytes === null) {
              return {
                projects: null,
                sort: Object.fromEntries(LOCAL_SECTIONS.map((key) => [key, prior.sort[key]]))
              }
            }
            const { order, ...projects } = decodeProjects(bytes)
            const sort = Object.fromEntries(LOCAL_SECTIONS.map((key) => [key, prior.sort[key]]))
            for (const [id, ids] of Object.entries(order)) sort[`project:${id}`] = ids
            return { projects, sort }
          },
          () => null
        )
      )
    },
    merge: mergeProjects
  }
  return {
    list: () => readProjects() ?? emptyProjects(),
    listSort: readSort,
    update: (change) =>
      edit(({ projects }) => ({ projects: change(projects ?? emptyProjects()) }), busy).projects,
    setSort(section, ids) {
      if (!validSection(section)) return readSort()
      return edit(({ projects, sort }) => {
        const requested = normalizeOrder(ids)
        if (!isProjectSection(section)) return { sort: { ...sort, [section]: requested } }
        const id = section.slice(8)
        if (!projects?.groups.some((group) => group.id === id)) return {}
        const matches = (sessionId) => projects.assignments[sessionId] === id
        return {
          sort: {
            ...sort,
            [section]: reorderVisible(
              (sort[section] ?? []).filter(matches),
              requested.filter(matches)
            )
          }
        }
      }, busy).sort
    },
    removeSession(sessionId) {
      return edit(
        ({ projects, sort }) => ({
          projects: projects
            ? removeSessionNesting(setAssignment(projects, sessionId, null), sessionId)
            : null,
          sort: stripSessionFromSort(sort, sessionId)
        }),
        busy
      )
    },
    /** 普通嵌套（侧栏布局）：写一次映射，落盘并触发云端布局同步。 */
    setNest(sessionId, parentId = null) {
      edit(
        ({ projects }) => {
          const current = normalizeProjects(projects ?? emptyProjects())
          const next = setSessionNest(current, sessionId, parentId)
          if (next === current) return null
          return { projects: next }
        },
        busy
      )
      return readProjects() ?? emptyProjects()
    },
    documents: new Map([[PROJECTS_SYNC_KEY, document]])
  }
}
