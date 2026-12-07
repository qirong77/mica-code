import { createHash } from 'node:crypto'
import { isValidSessionId } from './session-delete.js'
import { localSessionStore } from './local-session.js'
import { readLocalLiveTurn, readLocalTurnLease, localSessionDatabasePath, isProcessAlive } from '@packages/mica-session/sessionStore.js'

/** Stateless conditional read, not a run or a subscription owned by a chat host.
 * Cursors are per reader. A change to only the tiny live file must never reparse the archive. */
export function createExternalTurnReader({ isLocalRunning, readArchive, store,
  databasePath = localSessionDatabasePath() } = {}) {
  return async function readExternalTurn({ sessionId, since, from } = {}) {
    if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID')
    return readSqliteTurn({
      sessionId,
      since,
      from,
      isLocalRunning,
      readArchive,
      store: store ?? localSessionStore(),
      databasePath
    })
  }
}

async function readSqliteTurn({ sessionId, since, from, isLocalRunning, readArchive, store, databasePath }) {
  const owner = () => {
    const value = readLocalTurnLease(sessionId, databasePath)
    return value && isProcessAlive(value.pid) && !isLocalRunning(sessionId, value.pid) ? value : null
  }
  const start = owner()
  if (!start) return { status: 'ended' }
  const turn = createHash('sha256').update(JSON.stringify([sessionId, start.pid, start.token, start.createdAt])).digest('hex')
  const history = store.statSignature(sessionId)
  const sameHistory = since?.turn === turn && since.history === history
  const archive = !sameHistory && history ? await readArchive(sessionId, from) : null
  if (archive && store.statSignature(sessionId) !== history) return { status: 'retry' }
  const live = readLocalLiveTurn(sessionId, databasePath)
  const liveCursor = live?.sequence ?? 0
  const changed = !sameHistory || since.live !== liveCursor
  const preview = changed && live && live.token === start.token ? live : null
  const end = owner()
  if (!end) return { status: 'ended' }
  if (end.pid !== start.pid || end.token !== start.token || end.createdAt !== start.createdAt) return { status: 'retry' }
  if (!changed) return { status: 'unchanged' }
  return { status: 'following', cursor: { turn, history, live: liveCursor }, preview, ...(archive ? { archive } : {}) }
}

/**
 * 云模式下的同一个跟随：没有本机租约、也没有实时尾巴，唯一的信号是这条会话存档自己的
 * `revision` 与 `turnState`。
 *
 * 派生会话（子代理）就跑在别的进程里、写的是云端，本页永远收不到它的轮次事件；少了这条
 * 读取，那条会话在界面里只能是一张静止的历史。游标形状与本地一致，渲染层的跟随循环
 * 因此不需要知道会话存在哪里。
 */
export function createCloudTurnReader({ readMeta, readArchive } = {}) {
  return async function readCloudTurn({ sessionId, since, from } = {}) {
    if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID')
    const meta = await readMeta(sessionId)
    if (!meta) return { status: 'ended' }
    // 存档里的 turnState 是这个写入者自己最后保存的状态：它已经不是 running，
    // 就说明没有人在写这一轮（云模式拿不到租约，这是唯一能收尾的信号）。
    const revision = Number.isSafeInteger(meta.revision) ? meta.revision : null
    if (revision === null || meta.turnState !== 'running') return { status: 'ended' }
    const turn = String(meta.id || sessionId)
    if (since?.turn === turn && since?.history === revision) return { status: 'unchanged' }
    const archive = await readArchive(sessionId, from)
    return { status: 'following', cursor: { turn, history: revision, live: 0 }, preview: null, archive }
  }
}
