import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { ipcMain } from 'electron'
import { resolveMicaHome } from '@packages/mica-config/brand.js'
import {
  gitComparePinsDocument,
  readGitComparePins,
  removeGitComparePin,
  upsertGitComparePin
} from '@packages/mica-common/gitComparePins.js'

/**
 * 收藏的 Git 比较（Git 面板顶部那一排「一键切回这份 PR」）。
 *
 * 事实来源是 `$MICA_HOME/git-compare-pins.json` 这一份文件，不在渲染层的界面状态里：
 * 这只是「人/脚本/编辑器都读写同一份清单」的东西——一个 `job` 脚本在编辑器没开着的时候
 * 也能把 PR 写进来，两个窗口也不必各自维护一份。运行时负责校验、原子写、去重排序，
 * 并把变化推给所有页面；文件被外部改（脚本直接写、手改）时靠 mtime 轮询补一次推送。
 *
 * 校验与排序只走 `@packages/mica-common/gitComparePins`：宿主、脚本、页面看到的是同一份
 * 规则，别在这里再写一遍。
 */

/** 外部写文件时最多晚这么多才推给页面；自己的写立即推。 */
const WATCH_INTERVAL_MS = 800

let send = () => {}
let watchedFile = ''

export function setGitComparePinsBroadcaster(fn) {
  send = typeof fn === 'function' ? fn : () => {}
}

export function gitComparePinsFile() {
  return join(resolveMicaHome(), 'git-compare-pins.json')
}

function readDocument(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function readGitComparePinsFile() {
  return readGitComparePins(readDocument(gitComparePinsFile()))
}

function writePins(pins) {
  const file = gitComparePinsFile()
  mkdirSync(dirname(file), { recursive: true })
  // 先写临时文件再改名：脚本与界面可能同时写，读到半截 JSON 会让人觉得收藏全丢了。
  const temporary = `${file}.tmp`
  writeFileSync(temporary, `${JSON.stringify(gitComparePinsDocument(pins), null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}

/** 文件签名：内容换了（不管是谁写的）就让页面重读。 */
function signature(file) {
  try {
    const stat = statSync(file)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return ''
  }
}

let lastSignature = ''

function notify() {
  send('git:pins-changed', { file: gitComparePinsFile() })
}

/** 外部写入（脚本 / 手改）：换签名就推，别等页面自己想起刷新。 */
export function startGitComparePinsWatch() {
  const file = gitComparePinsFile()
  if (watchedFile === file) return
  stopGitComparePinsWatch()
  watchedFile = file
  lastSignature = signature(file)
  watchFile(file, { interval: WATCH_INTERVAL_MS }, () => {
    const next = signature(file)
    if (next === lastSignature) return
    lastSignature = next
    notify()
  })
}

export function stopGitComparePinsWatch() {
  if (watchedFile) unwatchFile(watchedFile)
  watchedFile = ''
  lastSignature = ''
}

/**
 * 一份收藏的增删改查。
 *
 * `list` 什么都不写；`put` / `remove` 每次先把文件重读一遍再改（不当缓存用），
 * 这样脚本刚写进来的那条不会被这里的旧快照覆盖掉。
 */
export function applyGitComparePins(payload = {}) {
  const action = typeof payload?.action === 'string' && payload.action ? payload.action : 'list'
  const file = gitComparePinsFile()
  if (action === 'list') return { ok: true, file, pins: readGitComparePinsFile() }

  const current = readGitComparePinsFile()
  if (action === 'put') {
    const result = upsertGitComparePin(current, payload?.pin)
    if (!result.pin) {
      return { ok: false, error: '收藏需要一个仓库路径（repository）', file, pins: current }
    }
    writePins(result.pins)
    lastSignature = signature(file)
    notify()
    return { ok: true, file, pins: result.pins, pin: result.pin }
  }
  if (action === 'remove') {
    const pins = removeGitComparePin(current, payload?.pin ?? payload?.id ?? payload)
    writePins(pins)
    lastSignature = signature(file)
    notify()
    return { ok: true, file, pins }
  }
  return { ok: false, error: `未知的收藏操作：${action}`, file, pins: current }
}

export function registerGitComparePinsIpc() {
  ipcMain.handle('git:compare-pins', (_event, payload = {}) => applyGitComparePins(payload))
  startGitComparePinsWatch()
}
