import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { parseUsageLedger } from '@packages/mica-web-shared/usage-ledger.js'
import { normalizeMachineId } from './session-origin-id.js'
import { readSessionUsageJson, sessionFileIdentity } from './session-usage-reader'
import {
  parseSessionEvents,
  parseSessionText,
  summarizeLedgerEntries,
  summarizeStatsSession
} from './stats-core'

/** 索引格式版本。形态一变就整份重建，不做迁移。 */
// v4：侧栏多了一个「在等你选」的标记（会话文件顶层 `awaitingInput`）。版本没变时旧缓存
// 行会一直缺这个字段，表现为这条提醒怎么都不出现——所以加字段必须同时升版本。
// 5：来源行带上 `pluginId`（统计页按插件归组的父级）。版本不提会让旧缓存行一直缺这个
// 字段，界面上子代理就只能是一串没有归属的类型名。
// v10：丢弃旧 reader 可能把 A 版投影记到 B 版签名下的缓存。
// v12：侧栏元信息加入会话顶层的创建机器。
const INDEX_VERSION = 12
/** 每批解析多少个会话文件就让出一次事件循环。 */
const BATCH_FILES = 16
/** Limit concurrent filesystem requests so a large directory cannot flood the thread pool. */
const STAT_BATCH_FILES = 32
/** 小文件解析及统计计算每批的主线程预算（毫秒）；大会话 JSON 在 worker 内解析。 */
const BATCH_BUDGET_MS = 12
/**
 * 大会话文件（会话跑久了会到几百 MB）每轮 checkpoint 都会变。侧栏 10s 轮询一次，
 * 每次都整份 JSON.parse 就是每 10s 按住主线程近一秒。运行中的大会话最多每 30s 重读一次；
 * 一旦跑完（turnState 不再是 running）立刻读最终结果。用的量界面本来就来自实时事件，
 * 侧栏这一行慢半分钟不影响。
 */
const LARGE_FILE_BYTES = 4 * 1024 * 1024
const LARGE_RUNNING_REPARSE_MS = 30_000
/**
 * 大会话（>4MB，实测 115MB 一份）每回合结束签名都会变，整份 JSON.parse 约 1.1s。
 * 侧栏每 10s 轮询一次，跑一轮就卡一次。文件头里有侧栏要的全部字段，所以先只更新
 * 元信息（标题 / 时间 / turnState），用量统计隔一段时间再整份算一次。
 */
const LARGE_STATS_REPARSE_MS = 30_000
const HEAD_BYTES = 4096
/** 「在等你选」那句话的上限，与会话文件的 `normalizeAwaitingInput` 同一个尺度。 */
const AWAITING_INPUT_MAX = 120

function normalizedTurnState(value) {
  return value === 'running' || value === 'completed' || value === 'aborted' || value === 'error'
    ? value
    : 'completed'
}

/** Use all identity/content fields available from stat. */
function fileSignature(fileSystem, file) {
  let stat
  try {
    stat = fileSystem.statSync(file, { bigint: true })
  } catch (error) {
    // Some injected/older file-system implementations do not support bigint stats.
    if (!(error instanceof TypeError)) throw error
    stat = fileSystem.statSync(file)
  }
  return sessionFileIdentity(stat)
}

/** Keep this projection aligned with the session-list behavior in stats.js. */
function parseSessionMeta(raw) {
  // 与 CLI 的 parsePersistedSession 保持一致的轻量校验：结构不完整的会话
  // 无法被 mica run/compact 恢复，不进入侧栏列表，避免点击后报
  // "Session not found: <id>"。
  if (!raw || typeof raw !== 'object') return null
  const snapshot = raw.snapshot
  if (!snapshot || typeof snapshot !== 'object') return null
  if (!Array.isArray(snapshot.messages) || !Array.isArray(snapshot.conversationMessages))
    return null
  // 档位名随模型而变，白名单会把 `max` / `minimal` 这类真实档位整条会话丢掉。
  if (typeof snapshot.effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(snapshot.effort))
    return null
  return sessionHeaderMeta(raw)
}

function sessionHeaderMeta(raw) {
  if (raw.version !== 1 || typeof raw.id !== 'string' || !raw.id.trim()) return null
  const updatedAtMs = Date.parse(raw.updatedAt)
  if (!Number.isFinite(updatedAtMs)) return null
  const createdAtMs = Date.parse(raw.createdAt)
  // 侧栏据此把子会话挂到父会话下面。没有父会话时整个键都不出现：行对象的形状对
  // 「有没有派生关系」保持稳定，也让缓存指纹不必为一个 null 多记一个字段。
  const parentSessionId =
    typeof raw.parentSessionId === 'string' && raw.parentSessionId.trim()
      ? raw.parentSessionId.trim()
      : null
  // 「在等你选」只是一句提示：轮次没在跑就不算（崩溃残留的 running 由调用方按租约再筛一
  // 道），形状不对按没有处理。
  const turnState = normalizedTurnState(raw.turnState)
  const originMachineId = normalizeMachineId(raw.originMachineId)
  const awaitingInput =
    typeof raw.awaitingInput === 'string' &&
    raw.awaitingInput.trim() &&
    turnState !== 'completed'
      ? raw.awaitingInput.trim().slice(0, AWAITING_INPUT_MAX)
      : null
  return {
    id: raw.id || null,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null,
    cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : null,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(awaitingInput ? { awaitingInput } : {}),
    ...(originMachineId ? { originMachineId } : {}),
    updatedAtMs,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
    turnState
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function metaChanged(prev, next) {
  if (!prev) return true
  return (
    prev.id !== next.id ||
    prev.title !== next.title ||
    prev.cwd !== next.cwd ||
    prev.parentSessionId !== next.parentSessionId ||
    prev.awaitingInput !== next.awaitingInput ||
    prev.originMachineId !== next.originMachineId ||
    prev.updatedAtMs !== next.updatedAtMs ||
    prev.createdAtMs !== next.createdAtMs ||
    prev.turnState !== next.turnState
  )
}

/**
 * 只读文件头拼出侧栏用的元信息。会话文件把顶层键与 `snapshot` 的开头几个字段
 * 写在最前面，所以不必为一个上百 MB 的文件整份 parse。缺字段就返回 null，
 * 调用方回落到完整解析——宁可贵一次，也不要显示错的标题。
 */
function readHeadMeta(fileSystem, file) {
  const head = readHeadText(fileSystem, file)
  if (!head) return null
  // Parse only the complete top-level prefix. Nested origin data (or escaped
  // title text) cannot be mistaken for the session's actual origin.
  const snapshot = /,\s*"snapshot"\s*:/.exec(head)
  if (!snapshot) return null
  try {
    return sessionHeaderMeta(JSON.parse(head.slice(0, snapshot.index) + '}'))
  } catch {
    return null
  }
}

/** 只读文件头几 KB：`turnState` 是顶层字段，出现在快照之前，不必整份解析。 */
function readHeadText(fileSystem, file) {
  if (typeof fileSystem.openSync !== 'function' || typeof fileSystem.readSync !== 'function') {
    return null
  }
  let fd = null
  try {
    fd = fileSystem.openSync(file, 'r')
    const buffer = Buffer.alloc(HEAD_BYTES)
    const bytes = fileSystem.readSync(fd, buffer, 0, HEAD_BYTES, 0)
    return buffer.subarray(0, bytes).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fileSystem.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function isRunningSession(fileSystem, file) {
  const head = readHeadText(fileSystem, file)
  if (head === null) return false
  return /"turnState"\s*:\s*"running"/.test(head)
}

/**
 * 扫描会话目录，产出两份投影：
 *
 * - `meta`：侧栏用的轻量行；
 * - `stats`：统计页用的「会话 × 本地日」聚合行（见 stats-core 的 summarizeStatsSession）。
 *
 * 统计投影另加一份「无会话用量」：`usage-ledger.jsonl`（`mica commit` 这类一次性插件
 * 命令写的账本）按工作目录聚成会话形状的行，标记 `ledger: true`——它进总量与来源占比，
 * 但不是一条会话，侧栏、活跃会话数与「按会话」里都不出现。
 *
 * 统计投影以前要整份 JSON.parse 所有会话文件（上千个文件、几百 MB），而且同步跑在主
 * 进程里——点开 Stats 会把整个运行时按住好几秒。现在结果按文件签名缓存在
 * `stats-index.json` 里，进程重启后只解析变过的文件；首次构建分批让出事件循环，界面
 * 全程可交互。
 *
 * 跨会话去重（老 fork 文件复制了源会话的用量记录）仍然按事件身份判给最早创建的会话，
 * 只是改成在聚合之前做：每个会话文件里的用量事件身份一并存进索引，归属变化时重读受
 * 影响的文件重算。
 */
export function createStatsScanner({
  directory,
  indexFile = null,
  ledgerFile = null,
  fileSystem = nodeFs,
  readJson = fileSystem === nodeFs
    ? readSessionUsageJson
    : async (file) => JSON.parse(fileSystem.readFileSync(file, 'utf8')),
  parseEvents = parseSessionEvents,
  summarize = summarizeStatsSession,
  summarizeLedger = summarizeLedgerEntries,
  parseText = parseSessionText,
  indexStore = null,
  onProgress = null,
  onRefreshError = null,
  indexWriteDelayMs = 1000
}) {
  if (typeof directory !== 'function') throw new TypeError('directory must be a function')

  const entries = new Map()
  // 正文投影单独缓存：内容搜索不进扫描的统计/元数据缓存（那份按扫描签名维护，
  // 这里的读法不同），但同样按文件签名只解析一次。
  const textCache = new Map()
  let indexLoaded = false
  let indexLoadPromise = null
  let indexDirty = false
  let writeTimer = null
  let inFlight = null
  let scanned = false
  let metaRefresh = null
  let owners = null
  let ownersDirty = true
  // 行对象来自 entries，引用本来就稳定；数组也一起缓存，侧栏才能靠引用相等跳过重渲染。
  let metaCache = null
  let statsCache = null
  // 无会话用量账本（`mica commit` 这类一次性命令）：按文件签名只解析一次。
  const noLedgerRows = []
  let ledgerRows = noLedgerRows
  // 上一次统计结果是用哪一份账本行装配出来的：账本换了新的一份才重算
  // （`currentLedgerRows()` 按签名缓存，签名没变时返回同一个数组引用）。
  let mergedLedger = null
  let ledgerSignature = null
  let ledgerLoaded = false
  const progress = { building: false, done: 0, total: 0 }

  function invalidateRows() {
    metaCache = null
    statsCache = null
  }

  const store =
    indexStore ||
    (typeof indexFile === 'function'
      ? {
          async read() {
            return nodeFs.promises.readFile(indexFile(), 'utf8')
          },
          async write(text) {
            await nodeFs.promises.writeFile(indexFile(), text, 'utf8')
          }
        }
      : null)

  function signatureOf(file) {
    try {
      return fileSignature(fileSystem, file)
    } catch {
      return null
    }
  }

  async function scanSignature(file) {
    if (fileSystem !== nodeFs) return signatureOf(file)
    try {
      return sessionFileIdentity(await nodeFs.promises.stat(file, { bigint: true }))
    } catch {
      return null
    }
  }

  function loadIndex() {
    if (!indexLoadPromise) indexLoadPromise = readIndex()
    return indexLoadPromise
  }

  async function readIndex() {
    if (indexLoaded) return
    indexLoaded = true
    if (!store) return
    let parsed
    try {
      parsed = JSON.parse(await store.read())
    } catch {
      return
    }
    if (!parsed || parsed.version !== INDEX_VERSION || !parsed.files) return
    const dir = directory()
    for (const [name, entry] of Object.entries(parsed.files)) {
      if (!entry || typeof entry.signature !== 'string') continue
      if (!Array.isArray(entry.identities)) continue
      entries.set(join(dir, name), {
        signature: entry.signature,
        meta: entry.meta || null,
        stats: entry.stats || null,
        identities: entry.identities,
        owned: typeof entry.owned === 'number' ? entry.owned : 0,
        // 上次整份解析的时间：跨进程保留，否则每次重启都会把刚跑过的大会话
        // 重新 parse 一遍（上百 MB 就是 1s）。
        parsedAt: typeof entry.parsedAt === 'number' ? entry.parsedAt : 0
      })
    }
    ownersDirty = true
    invalidateRows()
  }

  /** 索引写在后台：整份重写几 MB，不值得让任何 IPC 等它。 */
  function scheduleIndexWrite() {
    if (!store || !indexDirty || writeTimer) return
    writeTimer = setTimeout(() => {
      writeTimer = null
      if (!indexDirty) return
      indexDirty = false
      const dir = directory()
      const files = {}
      for (const [file, entry] of entries) {
        files[file.slice(dir.length + 1)] = {
          signature: entry.signature,
          meta: entry.meta,
          stats: entry.stats,
          identities: entry.identities,
          owned: entry.owned,
          parsedAt: entry.parsedAt || 0
        }
      }
      Promise.resolve(store.write(JSON.stringify({ version: INDEX_VERSION, files }))).catch(
        () => {}
      )
    }, indexWriteDelayMs)
    writeTimer.unref?.()
  }

  async function parseFile(file, signature) {
    let raw
    try {
      raw = await readJson(file, { expectedIdentity: signature })
    } catch (error) {
      if (error?.name !== 'SyntaxError' || signatureOf(file) !== signature) return null
      // 仅稳定版本的坏 JSON 按「没有投影」缓存；版本变化、IO/worker 等瞬时失败下次重试。
      return { meta: null, stats: null, identities: [], events: [] }
    }
    const after = signatureOf(file)
    if (after !== signature) return null
    const parsed = parseEvents(raw)
    return {
      meta: parseSessionMeta(raw),
      base: parsed?.session || null,
      events: parsed?.events || [],
      identities: parsed?.identities || []
    }
  }

  /** 归属表：一条用量事件身份属于最早创建的那个会话（并列时按 id 稳定排序）。 */
  function ensureOwners() {
    if (owners && !ownersDirty) return owners
    const ordered = [...entries.entries()].sort((a, b) => {
      const left = a[1].stats || a[1].meta || {}
      const right = b[1].stats || b[1].meta || {}
      const diff = (left.createdAtMs || 0) - (right.createdAtMs || 0)
      if (diff !== 0) return diff
      return String(left.id || a[0]).localeCompare(String(right.id || b[0]))
    })
    owners = new Map()
    for (const [file, entry] of ordered) {
      for (const identity of entry.identities) {
        if (!owners.has(identity)) owners.set(identity, file)
      }
    }
    ownersDirty = false
    return owners
  }

  function ownedCount(entry, file, ownerMap) {
    const seen = new Set()
    let count = 0
    for (const identity of entry.identities) {
      if (ownerMap.get(identity) !== file || seen.has(identity)) continue
      seen.add(identity)
      count += 1
    }
    return count
  }

  /**
   * 该会话真正拥有的用量事件：归属在它名下，且同一条记录在文件里重复出现时只算一次
   * （老 fork 快照里确实有逐字节重复的记录）。
   */
  function ownedEvents(file, events, ownerMap) {
    const seen = new Set()
    const owned = []
    for (const usage of events) {
      if (ownerMap.get(usage.identity) !== file) continue
      if (seen.has(usage.identity)) continue
      seen.add(usage.identity)
      owned.push(usage)
    }
    return owned
  }

  /** 把已解析的事件按归属聚合成日行；处理完就丢掉事件，不让上千个会话的事件常驻内存。 */
  function applyParsed(parsed, ownerMap) {
    for (const [file, result] of parsed) {
      const entry = entries.get(file)
      if (!entry) continue
      if (!result.base) {
        entry.stats = null
        entry.owned = 0
        invalidateRows()
        continue
      }
      const owned = ownedEvents(file, result.events, ownerMap)
      entry.stats = summarize(result.base, owned)
      entry.owned = owned.length
      invalidateRows()
    }
    parsed.clear()
  }

  async function doRefresh() {
    // These belong to this refresh, including ENOENT and head-only early returns.
    progress.parsedFiles = 0
    progress.added = 0
    delete progress.metaChanged
    await loadIndex()
    const dir = directory()
    let names
    try {
      const directoryNames = fileSystem === nodeFs
        ? await nodeFs.promises.readdir(dir)
        : fileSystem.readdirSync(dir)
      names = directoryNames.filter((name) => name.endsWith('.json'))
    } catch (error) {
      if (error?.code === 'ENOENT') {
        if (entries.size > 0) {
          entries.clear()
          textCache.clear()
          ownersDirty = true
          indexDirty = true
          invalidateRows()
          scheduleIndexWrite()
          onProgress?.({ ...progress, building: false, metaChanged: true })
        }
        return
      }
      // 目录暂时读不到（EMFILE/EACCES/IO）时保留上一次的结果，本次不更新缓存。
      return
    }

    const listed = new Set(names.map((name) => join(dir, name)))
    for (const file of entries.keys()) {
      if (listed.has(file)) continue
      entries.delete(file)
      progress.metaChanged = true
      textCache.delete(file)
      ownersDirty = true
      indexDirty = true
      invalidateRows()
    }

    // 新文件按文件名倒序处理：文件名以创建时间戳开头，这样刚跑完的会话先出现在界面上。
    const pending = []
    // 索引里没见过的文件是「新会话」，见过的但签名变了是「追加写入」。前者的最新一轮
    // 应当立刻出现在列表里，后者也要刷新计数——但没变过的老文件频繁变化的只有 mtime，
    // 它们不该反复触发页面重读（见下方 cleared 的说明）。
    let added = 0
    for (let offset = 0; offset < names.length; offset += STAT_BATCH_FILES) {
      const files = names.slice(offset, offset + STAT_BATCH_FILES).map((name) => join(dir, name))
      const signatures = await Promise.all(files.map(scanSignature))
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]
        const signature = signatures[i]
        if (!signature) {
          if (entries.delete(file)) {
            progress.metaChanged = true
            ownersDirty = true
            indexDirty = true
            invalidateRows()
          }
          continue
        }
        const entry = entries.get(file)
        if (entry?.signature === signature) continue
        if (!entry) added += 1
        // 大会话跑完一轮后签名就变了。整份重算要 1s 以上，而侧栏要的
        // 标题 / 时间 / turnState 都在文件头里：先用文件头更新元信息，
        // 用量统计等 LARGE_STATS_REPARSE_MS 之后再整份算。
        if (
          entry?.stats &&
          Number(signature.split(':')[2]) > LARGE_FILE_BYTES &&
          Date.now() - (entry.parsedAt || 0) < LARGE_STATS_REPARSE_MS
        ) {
          if (entry.metaSignature === signature) continue
          const headMeta = readHeadMeta(fileSystem, file)
          if (headMeta) {
            entry.metaSignature = signature
            // 头信息没变就不要动缓存：否则每次轮询都会让侧栏重算并重写索引。
            if (metaChanged(entry.meta, headMeta)) {
              entries.set(file, { ...entry, meta: headMeta })
              progress.metaChanged = true
              invalidateRows()
              indexDirty = true
            }
            continue
          }
        }
        if (entry && Number(signature.split(':')[2]) > LARGE_FILE_BYTES &&
            Date.now() - (entry.parsedAt || 0) < LARGE_RUNNING_REPARSE_MS &&
            isRunningSession(fileSystem, file)) continue
        pending.push({ file, signature })
      }
      // Injected synchronous filesystems also yield between batches.
      if (fileSystem !== nodeFs && offset + STAT_BATCH_FILES < names.length) await yieldToEventLoop()
    }
    pending.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0))

    if (!pending.length && !ownersDirty) {
      progress.building = false
      scheduleIndexWrite()
      if (progress.metaChanged) onProgress?.(progress)
      return
    }

    const parsed = new Map()
    const parsedFiles = new Set()
    progress.building = true
    progress.total = pending.length
    progress.done = 0
    let index = 0
    while (index < pending.length) {
      // 大文件在 worker 内读取；小文件解析和事件聚合仍按时间切批，避免连续占用主线程。
      const startedAt = Date.now()
      let taken = 0
      while (index < pending.length && taken < BATCH_FILES) {
        if (taken > 0 && Date.now() - startedAt >= BATCH_BUDGET_MS) break
        const { file, signature } = pending[index]
        index += 1
        taken += 1
        const result = await parseFile(file, signature)
        // 读到一半被改写：下一次扫描重新读，这次不写缓存。
        if (!result) continue
        parsed.set(file, result)
        parsedFiles.add(file)
        entries.set(file, {
          signature,
          parsedAt: Date.now(),
          meta: result.meta,
          stats: null,
          identities: result.identities,
          owned: 0
        })
        invalidateRows()
        ownersDirty = true
      }
      progress.done = index
      onProgress?.(progress)
      await yieldToEventLoop()
    }
    const ownerMap = ensureOwners()
    applyParsed(parsed, ownerMap)
    progress.building = false
    // 结束这一轮时带上「新增了几个会话」，页面据此判断要不要重读整份列表：并发调用
    // 的 scanMeta 拿的是已解析的那部分，没有这两个数就分不清是真有会话变了还是只在补索引。
    progress.parsedFiles = parsedFiles.size
    progress.added = added
    onProgress?.(progress)

    // 归属变化（文件被删 / 老 fork 文件新增）会让未变化会话的去重结果失效：
    // 只对「拥有的记录数对不上」的那些会话重读一次文件，重算它们的日行。
    const stale = []
    for (const [file, entry] of entries) {
      if (parsedFiles.has(file) || !entry.stats) continue
      if (ownedCount(entry, file, ownerMap) === entry.owned) continue
      stale.push(file)
    }
    for (const file of stale) {
      const entry = entries.get(file)
      if (!entry) continue
      const result = await parseFile(file, entry.signature)
      if (!result) continue
      entry.identities = result.identities
      entry.owned = 0
      if (result.base) {
        const owned = ownedEvents(file, result.events, ownerMap)
        entry.stats = summarize(result.base, owned)
        entry.owned = owned.length
      } else {
        entry.stats = null
      }
      invalidateRows()
    }
    if (parsedFiles.size || stale.length) indexDirty = true
    scheduleIndexWrite()
  }

  function refresh() {
    if (inFlight) return inFlight
    inFlight = doRefresh().then(() => { scanned = true }).finally(() => {
      inFlight = null
      progress.building = false
    })
    return inFlight
  }

  // A write can land after the current scan has passed that file. Keep only
  // one follow-up queued behind an in-flight refresh.
  let queuedChange = null
  function refreshAfterChange() {
    if (!inFlight) return refresh()
    if (!queuedChange) {
      queuedChange = inFlight.catch(() => {}).then(() => {
        queuedChange = null
        return refresh()
      })
    }
    return queuedChange
  }

  function metaRows() {
    const rows = []
    for (const entry of entries.values()) if (entry.meta) rows.push(entry.meta)
    return rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  }

  function statsRows() {
    const rows = []
    for (const entry of entries.values()) if (entry.stats) rows.push(entry.stats)
    return rows
  }

  function sortStats(rows) {
    return rows.sort(
      (a, b) => a.createdAtMs - b.createdAtMs || String(a.id).localeCompare(String(b.id))
    )
  }

  /**
   * 无会话用量账本的行。文件不存在就是没有（绝大多数人不会跑一次性插件命令），
   * 签名没变时复用上一次的结果，所以每 30 秒的轮询不会重读它。
   */
  function currentLedgerRows() {
    if (typeof ledgerFile !== 'function') return noLedgerRows
    const file = ledgerFile()
    if (!file) return noLedgerRows
    const signature = signatureOf(file)
    // 签名按原值缓存（文件不存在时是 `null`，也照样记住）：账本没被创建、或者正在被
    // 另一个进程重写时，每次轮询都重解析一遍，30s 一次的统计刷新就白烧了。
    if (ledgerLoaded && signature === ledgerSignature) return ledgerRows
    ledgerLoaded = true
    ledgerSignature = signature
    let rows = noLedgerRows
    if (signature) {
      let text = ''
      try {
        text = fileSystem.readFileSync(file, 'utf8')
      } catch {
        // 读不到（权限/IO）时当作没有账本，不让它把整个统计打挂。
        text = ''
      }
      rows = summarizeLedger(parseUsageLedger(text))
    }
    ledgerRows = rows
    mergedLedger = null
    statsCache = null
    return ledgerRows
  }

  return {
    progress,
    refreshAfterChange,

    /** 侧栏会话列表：最近更新的在前。 */
    async scanMeta({ staleWhileRevalidate = false, cachedOnly = false } = {}) {
      // A source-only change or SSE reconnect consumes the host's current index.
      // A newly restarted host still performs its normal initial validation.
      if (cachedOnly && scanned) return (metaCache ??= metaRows())
      if (staleWhileRevalidate) {
        await loadIndex()
        if (entries.size > 0) {
          if (!metaCache) metaCache = metaRows()
          const previous = metaCache
          // A sidebar read must not await usage parsing for every changed session.
          // The existing progress channel publishes the refreshed metadata afterwards.
          if (!metaRefresh) metaRefresh = refresh().catch((error) => onRefreshError?.(error))
            .finally(() => { metaRefresh = null })
          return previous
        }
      }
      // 索引还在构建时先给已解析的部分：页面收到 stats:changed 重读时能逐步填充，
      // 而不是所有请求一起挂到同一个扫描上、最后一次性出现。
      if (progress.building) return metaRows()
      await refresh()
      if (!metaCache) metaCache = metaRows()
      return metaCache
    },

    /** 统计页数据：按创建时间升序（与去重结果的稳定顺序一致）。 */
    async scanStats() {
      if (progress.building) return sortStats(statsRows())
      await refresh()
      // 账本换了一份新的（一次性命令又跑了几次）时，缓存下来的统计已经不是最新的，
      // 必须重算；账本没变就原样返回上一次那个数组（热扫描不要重新装配一遍）。
      // `currentLedgerRows()` 自己按签名缓存，签名没变时返回同一个数组引用。
      const ledger = currentLedgerRows()
      if (statsCache && ledger !== mergedLedger) statsCache = null
      if (!statsCache) {
        statsCache = ledger.length ? sortStats([...statsRows(), ...ledger]) : sortStats(statsRows())
        mergedLedger = ledger
      }
      return statsCache
    },

    /** 该会话真正拥有的用量事件身份；未知会话返回 null（调用方原样返回记录）。 */
    async ownedIdentities(sessionId) {
      await refresh()
      const ownerMap = ensureOwners()
      for (const [file, entry] of entries) {
        const id = entry.stats?.id || entry.meta?.id
        if (id !== sessionId) continue
        const owned = new Set()
        for (const identity of entry.identities) {
          if (ownerMap.get(identity) === file) owned.add(identity)
        }
        return owned
      }
      return null
    },

    /**
     * 单个会话的正文投影（内容搜索用）。按文件签名增量缓存：同一份文件只在第一次搜索时
     * 解析一遍，之后每个查询都只在内存的字符串上匹配。文件在读取期间被改写时返回 null
     * （本次跳过，下一次搜索会重新读），不返回半份数据。
     */
    async readText(file) {
      const signature = signatureOf(file)
      if (!signature) return null
      const cached = textCache.get(file)
      if (cached?.signature === signature) return cached.value
      let raw
      try {
        raw = await readJson(file, { mode: 'text', expectedIdentity: signature })
      } catch {
        return null
      }
      if (signatureOf(file) !== signature) return null
      const value = parseText(raw)
      textCache.set(file, { signature, value })
      return value
    }
  }
}
