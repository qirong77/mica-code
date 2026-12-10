import { lstat, open, readlink } from 'fs/promises'
import path from 'path'
import { ipcMain } from 'electron'
import {
  baseBranchLabel,
  compareChangePaths,
  parseNumstat,
  parseStatusCode,
  statusFromCode,
  sumLineChanges
} from './git-core'
import {
  getBranchSummary,
  getFile,
  getRefSummary,
  getRefs,
  resolveRef as resolveCompareRef
} from './git-compare'
import {
  cachedWorktreeRead,
  discardFile,
  discardDirectory,
  cachedRepository,
  getRepository,
  repositoryRootOf,
  getWorkspaceStatus,
  git,
  gitErrorMessage,
  stageFile,
  unstageFile,
  worktreeEpochOf,
  worktreeSignature
} from './git-ops'
import { blameLine } from './git-blame'
import { getCommit, getLog } from './git-log'
import { releaseWatchers, unwatchRepository, watchRepository } from './git-watch'
import { logger, SLOW_MS } from './log'

const gitLog = logger('git')

const ADDED_FILE_CHUNK_SIZE = 64 * 1024
const ADDED_FILE_WORKERS = 4
let summaryScanId = 0
// 两个入口共用仓库级限频：同一次扫描只留一条阶段诊断。
const lastSummaryLogAt = new Map()
const SUMMARY_LOG_INTERVAL_MS = 30_000
const SUMMARY_DETAILS = Symbol('git-summary-details')

/** 徽标自己那一层缓存：比全树扫描的 5s 长，配合「先回旧值、后台重算」。 */
const CHANGE_COUNTS_TTL_MS = 20_000
const changeCountsState = new Map()
const changeCountsInFlight = new Map()

async function getSummary(cwd, { refresh = false, invalidate = false } = {}) {
  const { root, base } = await cachedRepository(cwd)
  const diagnostics = { cache: 'uncached', epoch: worktreeEpochOf(root) }
  // 顶栏徽标（change-counts）与 Git 面板（summary）要的是同一份全树扫描，10s 的 Git
  // 轮询 + 3s 的文件视图轮询又会各自来一次：同一仓库在几秒内复用结果，切换分支或
  // 我们自己写过工作区（stage/unstage/discard）时缓存自动失效。
  const startedAt = Date.now()
  const summary = await cachedWorktreeRead(root, `summary:${base}`, () => readSummary(root, base), {
    refresh,
    invalidate,
    diagnostics
  })
  logSummaryDetail('summary-detail', root, summary, diagnostics, startedAt)
  return summary
}

function logSummaryDetail(event, root, summary, diagnostics, startedAt) {
  const details = summary[SUMMARY_DETAILS]
  const elapsed = Date.now() - startedAt
  const previousLog = lastSummaryLogAt.get(root) || 0
  if (elapsed >= SLOW_MS && Date.now() - previousLog >= SUMMARY_LOG_INTERVAL_MS) {
    lastSummaryLogAt.set(root, Date.now())
    gitLog.warn(event, {
      ms: elapsed,
      status: details?.status || 0,
      diff: details?.diff || 0,
      files: details?.files || summary.files.length,
      bytes: details?.bytes || 0,
      cache: diagnostics.cache,
      cachewait: diagnostics.cachewait || 0,
      epoch: diagnostics.epoch,
      scanid: details?.scanid || 0
    })
  }
}

async function timedGit(root, args, details, field) {
  const startedAt = Date.now()
  try {
    return await git(root, args)
  } finally {
    details[field] = Date.now() - startedAt
  }
}

function lineCounter() {
  let bytes = 0
  let nul = false
  let lines = 0
  let lastByte = -1
  return {
    add(chunk) {
      bytes += chunk.length
      for (const byte of chunk) {
        if (byte === 0) nul = true
        if (byte === 10) lines += 1
        lastByte = byte
      }
    },
    result() {
      return {
        additions: nul ? 0 : lines + (bytes > 0 && lastByte !== 10 ? 1 : 0),
        deletions: 0,
        binary: nul,
        bytes
      }
    }
  }
}

function sameFile(left, right) {
  return left?.dev === right?.dev && left?.ino === right?.ino
}

/** Read an added path without ever following a symlink to its target. */
async function countAddedFile(filePath) {
  const before = await lstat(filePath)
  if (before.isSymbolicLink()) {
    const target = await readlink(filePath)
    const after = await lstat(filePath)
    if (!sameFile(before, after)) return null
    const counter = lineCounter()
    counter.add(Buffer.from(target))
    return counter.result()
  }
  if (!before.isFile()) return null

  const handle = await open(filePath, 'r')
  try {
    // If the path was replaced between lstat and open, do not read the new
    // file (and especially not a newly installed symlink target).
    const opened = await handle.stat()
    if (!sameFile(before, opened)) return null
    const counter = lineCounter()
    const chunk = Buffer.allocUnsafe(ADDED_FILE_CHUNK_SIZE)
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (!bytesRead) break
      counter.add(chunk.subarray(0, bytesRead))
    }
    const after = await lstat(filePath)
    if (!sameFile(before, after)) return null
    return counter.result()
  } finally {
    await handle.close()
  }
}

async function countAddedFiles(paths, details) {
  const results = new Array(paths.length)
  const errors = []
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next++
      if (index >= paths.length) return
      try {
        const result = await countAddedFile(paths[index])
        results[index] = result
        if (result) details.bytes += result.bytes
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
        errors.push(error)
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(ADDED_FILE_WORKERS, paths.length) }, () => worker())
  )
  if (errors.length) throw errors[0]
  return results
}

async function readSummary(root, base) {
  const details = { status: 0, diff: 0, files: 0, bytes: 0, scanid: ++summaryScanId }
  const [statusResult, numstatResult] = await Promise.allSettled([
    timedGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], details, 'status'),
    timedGit(root, ['diff', base, '--numstat', '--no-renames', '--'], details, 'diff')
  ])
  if (statusResult.status === 'rejected') throw statusResult.reason
  if (numstatResult.status === 'rejected') throw numstatResult.reason
  const statusOutput = statusResult.value
  const numstatOutput = numstatResult.value
  const codes = parseStatusCode(statusOutput)
  const numstats = parseNumstat(numstatOutput)
  const files = []

  const addedPaths = []
  for (const [filePath, code] of codes) {
    const status = statusFromCode(code)
    if (!numstats.has(filePath) && status === 'added') addedPaths.push(path.join(root, filePath))
  }
  const addedStats = await countAddedFiles(addedPaths, details)
  let addedIndex = 0

  for (const [filePath, code] of codes) {
    const status = statusFromCode(code)
    let stat = numstats.get(filePath)
    if (!stat && status === 'added') {
      stat = addedStats[addedIndex++]
      // A staged addition removed again from the worktree has no final diff
      // against HEAD.  A file replaced during the bounded read has the same
      // safe zero-information result rather than a count for the wrong path.
      if (!stat) continue
    }
    files.push({
      path: filePath,
      status,
      // 原始两字符 `XY`：索引侧 + 工作区侧。源代码管理面板按它分
      // 「暂存的更改 / 更改」两段（未跟踪是 `??`，只算工作区侧）。
      code,
      additions: stat?.additions || 0,
      deletions: stat?.deletions || 0,
      binary: stat?.binary || false
    })
  }

  files.sort((a, b) => compareChangePaths(a.path, b.path))
  details.files = files.length
  const summary = { root, files, ...sumLineChanges(files) }
  Object.defineProperty(summary, SUMMARY_DETAILS, { value: details })
  return summary
}

/**
 * 顶栏徽标只要「多少变更」：文件数与加/删行合计。故意复用 `getSummary` 而不是另算
 * 一遍——徽标和 GIT 面板显示的是同一个工作区，数字不一致比数字不准更糟。
 *
 * 这一步是**整棵工作区的扫描**（`status --untracked-files=all` + `diff --numstat`），
 * 大仓库上单次要 1–2 秒，超时的那几次能到 20 秒以上。页面每 20 秒问一次，就得让主进程
 * 每 20 秒完整扫一遍；窗口开得多时还会互相叠。所以这里再套一层：
 * - 20 秒内的同一仓库直接返回（多个窗口共用一次扫描）；
 * - 过期后**先回旧值**，后台重算，下一次轮询就拿到新的——徽标是个数字，晚 20 秒
 *   更新看不出来，把一次全树扫描挡在 IPC 之外却是实打实的；
 * - 切分支 / 提交（HEAD 变了）、我们改过工作区（stage / discard / 保存文件）时不许
 *   返回旧值：那时数字必须立刻对得上。
 */
async function getChangeCounts(cwd, { refresh = false, invalidate = false } = {}) {
  const { root, base } = await cachedRepository(cwd)
  const key = `${root}\u0000${base}`
  const head = worktreeSignature(root)
  const epoch = worktreeEpochOf(root)
  const signature = head ? `${head}|${epoch}` : null
  const cached = changeCountsState.get(key)

  const read = async () => {
    const previous = changeCountsInFlight.get(key)
    if (!refresh && previous?.signature === signature && previous.epoch === epoch) {
      return previous.promise
    }
    const pending = { signature, epoch, promise: null }
    pending.promise = (async () => {
      const diagnostics = { cache: 'uncached', epoch }
      const startedAt = Date.now()
      // 与 `getSummary` 共用全树扫描，只把三个数字交出去；自动变化仍合并在途扫描。
      const summary = await cachedWorktreeRead(
        root,
        `summary:${base}`,
        () => readSummary(root, base),
        { refresh, invalidate, diagnostics }
      )
      logSummaryDetail('change-counts-detail', root, summary, diagnostics, startedAt)
      const value = {
        root: summary.root,
        files: summary.files.length,
        additions: summary.additions,
        deletions: summary.deletions
      }
      // 旧 generation 的读取、被手动刷新取代的后台读取，都不能回填最新的徽标缓存。
      if (
        signature &&
        changeCountsInFlight.get(key) === pending &&
        worktreeEpochOf(root) === epoch &&
        worktreeSignature(root) === head
      ) {
        changeCountsState.set(key, { signature, at: Date.now(), value })
      }
      return value
    })()
    changeCountsInFlight.set(key, pending)
    try {
      return await pending.promise
    } finally {
      if (changeCountsInFlight.get(key) === pending) changeCountsInFlight.delete(key)
    }
  }

  // 没有旧值可用（第一次问、刚切分支、我们刚改过工作区）或用户主动刷新：这次必须等。
  // invalidate 是 git:changed / turn 结束的自动刷新，等新结果但允许多个窗口共用扫描。
  if (!signature || !cached || refresh || invalidate || cached.signature !== signature) {
    return read()
  }

  if (Date.now() - cached.at >= CHANGE_COUNTS_TTL_MS) {
    // 同一签名的旧值仍可用：立刻返回，后台补一次；失败后下次轮询可以重试。
    void read().catch(() => {})
  }
  return cached.value
}

/**
 * 仓库身份（根目录 / 分支 / 项目名）的读取。
 *
 * 每次都要 spawn 一次 `git rev-parse`，而每个窗口都在轮询它：编辑器页 3s、主窗口 10s，
 * 开着 8 个窗口时实测每 4s 一次、一天两千多次。机器被别的东西拖慢到一次 spawn 要几秒
 * 时，这些调用会互相叠上来（实测同时 4 个），越叠越慢。
 *
 * 与全树扫描共用 `cachedWorktreeRead`：`headSignature` 已经把「切分支 / 提交」算作失效，
 * 所以检出之后立刻读到的就是新分支名，不需要额外打点。
 */
async function getStatus(cwd) {
  const started = Date.now()
  const diagnostics = { cache: 'uncached' }
  let rootMs = 0
  try {
    const root = repositoryRootOf(cwd, { strict: true })
    rootMs = Date.now() - started
    if (!root) return await getWorkspaceStatus(cwd)
    return await cachedWorktreeRead(root, 'workspace-status', () => getWorkspaceStatus(root), {
      diagnostics
    })
  } finally {
    const ms = Date.now() - started
    if (ms >= SLOW_MS) gitLog.warn('status-detail', { ms, rootMs, cache: diagnostics.cache })
  }
}
async function resolveRef(cwd, ref, kinds = ['branch', 'tag']) {
  const refs = await getRefs(cwd)
  const values = [...refs.branches, ...refs.tags]
  const match = values.find((item) => kinds.includes(item.kind) && item.ref === ref)
  if (!match) throw new Error('所选 Git 引用已不存在，请刷新后重试')
  return { root: refs.root, match }
}

async function createBranch(cwd, name) {
  const branch = typeof name === 'string' ? name.trim() : ''
  if (!branch) throw new Error('请输入分支名称')
  const { root } = await getRepository(cwd)
  await git(root, ['check-ref-format', '--branch', branch])
  await git(root, ['checkout', '-b', branch])
  return getStatus(root)
}

async function checkoutBranch(cwd, ref) {
  const { root, match } = await resolveRef(cwd, ref, ['branch', 'remote'])
  // 远端分支不能直接签出（那会停在游离 HEAD 上）：本地没有同名分支时建一个跟踪它的
  // 新分支，已经有就直接签出本地那条——与 VS Code 的分支选择器一致。
  const fromRemote = match.kind === 'remote'
  const name = fromRemote ? baseBranchLabel(match.name) : match.name
  if (!name) throw new Error('所选 Git 引用已不存在，请刷新后重试')
  if (name.startsWith('-')) throw new Error('不支持签出以连字符开头的分支')
  await git(root, ['check-ref-format', '--branch', name])
  if (fromRemote && !(await hasLocalBranch(root, name))) {
    await git(root, ['checkout', '--track', match.name])
  } else {
    await git(root, ['checkout', name])
  }
  return getStatus(root)
}

async function hasLocalBranch(root, name) {
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])
    return true
  } catch {
    return false
  }
}

// 目录不是仓库是常态（主目录、临时目录、还没 init 的项目），不是失败：回 `error: null`
// 让调用方当成「这里没有仓库」。否则每 10s 的 `git:status` 都会在日志与 Performance
// 面板里记成一次失败，真正要看的错误被埋掉。
function workspaceError(error) {
  // 只有本地发现确认没有 .git 标记才是空状态；损坏的 .git 也可能让 Git 报同一句话。
  return error?.code === 'MICA_NOT_A_REPOSITORY' ? null : gitErrorMessage(error)
}

/**
 * 已经挂过生命周期监听的 webContents。页面刷新 / 崩溃时旧页面来不及发 `git:unwatch`，
 * 它留下的订阅只能由宿主代撤（见 host/git-watch.js 的 `releaseWatchers`）。
 * 同一 webContents 只挂一次：每次 watch 都挂 `once` 会让 listener 一直堆着。
 */
const sendersWithLifecycle = new WeakSet()

function trackSenderLifecycle(sender) {
  if (!sender || typeof sender !== 'object' || sendersWithLifecycle.has(sender)) return
  sendersWithLifecycle.add(sender)
  // 服务端模式（server/electron-shim.js）的 sender 是进程内单例，没有 webContents 生命周期。
  if (typeof sender.on !== 'function' || typeof sender.once !== 'function') return
  const id = sender.id
  // 重新加载一开头就触发（⌘R / 崩溃后的 reload）：此时旧页面的订阅还在，新页面还没开始
  // watch，按 id 清掉正合适；晚到的 unwatch 删的是集合里不存在的成员，不会误伤别的页面。
  sender.on('did-start-loading', () => releaseWatchers(id))
  // 渲染进程崩掉、又没有自动重载时，不会再触发 did-start-loading：这里也撤一次。
  sender.on('render-process-gone', () => releaseWatchers(id))
  // 窗口关掉之后这个 id 不会再用，监听留 `once` 就够。
  sender.once('destroyed', () => releaseWatchers(id))
}

export function registerGitIpc() {
  // 页面声明「我在看这个仓库」：宿主对 `.git` 起 fs.watch，提交 / 切分支 / 暂存
  // 一发生就 `git:changed` 推过来，不必等下一轮轮询（见 host/git-watch.js）。
  // 订阅者记成发送方 webContents 的 id，页面被换掉时宿主能代它撤销。
  ipcMain.handle('git:watch', (event, { cwd } = {}) => {
    trackSenderLifecycle(event.sender)
    return watchRepository(cwd, event.sender?.id)
  })

  ipcMain.handle('git:unwatch', (event, { cwd } = {}) =>
    unwatchRepository(cwd, event.sender?.id)
  )

  ipcMain.handle('git:status', async (_event, { cwd } = {}) => {
    try {
      return { status: await getStatus(cwd), error: null }
    } catch (error) {
      return { status: null, error: workspaceError(error) }
    }
  })

  ipcMain.handle('git:summary', async (_event, { cwd, refresh, invalidate } = {}) => {
    try {
      return {
        repository: await getSummary(cwd, {
          refresh: refresh === true,
          invalidate: invalidate === true
        }),
        error: null
      }
    } catch (error) {
      return { repository: null, error: workspaceError(error) }
    }
  })

  ipcMain.handle('git:change-counts', async (_event, { cwd, refresh, invalidate } = {}) => {
    try {
      return {
        counts: await getChangeCounts(cwd, {
          refresh: refresh === true,
          invalidate: invalidate === true
        }),
        error: null
      }
    } catch (error) {
      return { counts: null, error: workspaceError(error) }
    }
  })

  ipcMain.handle('git:branch-summary', async (_event, { cwd, base, direct } = {}) => {
    try {
      return { repository: await getBranchSummary(cwd, { base, direct }), error: null }
    } catch (error) {
      return { repository: null, error: gitErrorMessage(error) }
    }
  })

  // 分支对分支（PR 视图）：`head` 相对主分支的改动，不读工作区，也不改任何目录。
  ipcMain.handle('git:ref-summary', async (_event, { cwd, head, base, direct } = {}) => {
    try {
      return { repository: await getRefSummary(cwd, { head, base, direct }), error: null }
    } catch (error) {
      return { repository: null, error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:refs', async (_event, { cwd } = {}) => {
    try {
      return { refs: await getRefs(cwd), error: null }
    } catch (error) {
      return { refs: null, error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:checkout', async (_event, { cwd, ref } = {}) => {
    try {
      return { status: await checkoutBranch(cwd, ref), error: null }
    } catch (error) {
      return { status: null, error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:create-branch', async (_event, { cwd, name } = {}) => {
    try {
      return { status: await createBranch(cwd, name), error: null }
    } catch (error) {
      return { status: null, error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:resolve-ref', (_event, { cwd, ref } = {}) => resolveCompareRef(cwd, ref))

  ipcMain.handle('git:file', (_event, { cwd, filePath, base, options } = {}) =>
    getFile(cwd, filePath, options || base)
  )

  // 行悬停用：`{ ref, index, line, expectedText }` 三种取值口径见 `git-blame.js`；读失败（文件不在
  // 那个提交里、还没提交过）回 `{ error }` 而不是抛错——悬停不该把界面变成红字。
  ipcMain.handle(
    'git:blame',
    (_event, { cwd, filePath, ref = null, index = false, line, expectedText } = {}) =>
      blameLine(cwd, filePath, { ref, index: index === true, line, expectedText })
  )

  // 图谱页面：提交历史（只读）与单条提交的详情。
  ipcMain.handle('git:log', async (_event, { cwd, ref = null, max, skip } = {}) => {
    try {
      return { history: await getLog(cwd, { ref, max, skip }), error: null }
    } catch (error) {
      return { history: null, error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:commit', async (_event, { cwd, hash } = {}) => {
    try {
      return { detail: await getCommit(cwd, hash), error: null }
    } catch (error) {
      return { detail: null, error: gitErrorMessage(error) }
    }
  })

  // 以下三个是写操作（对应 VS Code 源代码管理里行内悬浮出来的按钮）。
  // 路径一律经 `safeFilePath` 校验，越出仓库直接报错。
  ipcMain.handle('git:stage', async (_event, { cwd, filePath } = {}) => {
    try {
      await stageFile(cwd, filePath)
      return { error: null }
    } catch (error) {
      return { error: gitErrorMessage(error) }
    }
  })

  ipcMain.handle('git:unstage', async (_event, { cwd, filePath } = {}) => {
    try {
      await unstageFile(cwd, filePath)
      return { error: null }
    } catch (error) {
      return { error: gitErrorMessage(error) }
    }
  })

  // 不可逆：调用方（渲染层）必须先确认。
  ipcMain.handle('git:discard', async (_event, { cwd, filePath } = {}) => {
    try {
      await discardFile(cwd, filePath)
      return { error: null }
    } catch (error) {
      return { error: gitErrorMessage(error) }
    }
  })

  // 文件夹级回退：目录下所有已跟踪的文件回到索引里那份，未跟踪文件删掉。同样不可逆。
  ipcMain.handle('git:discard-dir', async (_event, { cwd, dirPath } = {}) => {
    try {
      return { result: await discardDirectory(cwd, dirPath), error: null }
    } catch (error) {
      return { result: null, error: gitErrorMessage(error) }
    }
  })
}
