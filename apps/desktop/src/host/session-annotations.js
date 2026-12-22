import { createHash } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { acquireProcessLock } from '@packages/mica-common/processLock.js'
import {
  annotationCounts,
  annotationsOf,
  normalizeSessionAnnotations,
  readAllSessionAnnotations,
  readSessionAnnotations,
  readSessionAnnotationsFile,
  sessionAnnotationsPath,
  setSessionAnnotations,
  toggleSessionAnnotation,
  writeSessionAnnotations,
  writeSessionAnnotationsFile
} from '@packages/mica-plugin/sessionAnnotations.js'
import {
  BUILTIN_TAGS_FILE,
  BUILTIN_TAGS_NAME,
  BUILTIN_TAGS_PROVIDER_ID,
  DEFAULT_BUILTIN_TAGS,
  applySessionTags,
  decodeSessionTags,
  encodeSessionTags
} from './session-tags-codec.js'

export { BUILTIN_TAGS_FILE, BUILTIN_TAGS_NAME, BUILTIN_TAGS_PROVIDER_ID, DEFAULT_BUILTIN_TAGS }

/**
 * 会话行标记（宿主的读取面）。
 *
 * 有**两类来源**，结构完全一样，界面一视同仁：
 *
 * - 内置标签：标签是产品自带的能力，不属于任何插件，数据在 `$MICA_HOME/session-tags.json`；
 * - 插件来源：谁在 `$MICA_HOME/plugin-data/<id>/session-annotations.json` 里声明了 options，
 *   谁就出现在侧栏的圆点与右键菜单里。宿主不认识具体插件，只按 options 的颜色画点、按
 *   options 的名字生成二级菜单。
 *
 * 回写按来源 id 定位文件，只 toggle 一个 option；来源自己的业务规则（能不能删、上限多少）
 * 不在宿主这边判断，来源读回文件就能看到变化。
 */

function micaHome() {
  return process.env.MICA_HOME || resolveMicaHome()
}

let broadcastAnnotations = () => {}
let scheduleBuiltinTagsSync = () => {}

/**
 * 由 server 注入：来源的页面改了自己的色板之后，所有窗口的侧栏都得重读一次。
 *
 * 走独立通道而不是 `stats:changed`：后者会让每个窗口重新序列化整份会话列表，而这里
 * 变的只是会话行上那几个点。
 */
export function setAnnotationBroadcaster(fn) {
  broadcastAnnotations = typeof fn === 'function' ? fn : () => {}
}

/** 所有窗口重读会话行标记（云端拉下新标签时也走这一条）。 */
export function notifyAnnotationsChanged(pluginId) {
  broadcastAnnotations('annotations:changed', { pluginId })
}

/**
 * 由 stats 注入：内置标签本地改完之后攒一下再推给云端（云端模式下才有实例）。
 *
 * 插件来源各自负责同步，宿主只替内置标签排这一次推送。
 */
export function setBuiltinTagsSyncScheduler(fn) {
  scheduleBuiltinTagsSync = typeof fn === 'function' ? fn : () => {}
}

function scheduleSyncIfBuiltin(id) {
  if (id === BUILTIN_TAGS_PROVIDER_ID) scheduleBuiltinTagsSync()
}

/** 来源 id → 数据文件：内置标签在 home 根上，插件来源在自己的 plugin-data 目录里。 */
function providerFile(home, id) {
  return id === BUILTIN_TAGS_PROVIDER_ID
    ? join(home, BUILTIN_TAGS_FILE)
    : sessionAnnotationsPath(home, id)
}

function readProvider(home, id) {
  return id === BUILTIN_TAGS_PROVIDER_ID
    ? readSessionAnnotationsFile(providerFile(home, id))
    : readSessionAnnotations(home, id)
}

function writeProvider(home, id, data) {
  if (id === BUILTIN_TAGS_PROVIDER_ID) writeSessionAnnotationsFile(providerFile(home, id), data)
  else writeSessionAnnotations(home, id, data)
}

/**
 * 内置标签第一次落盘。
 *
 * 标签是用户自己的分类习惯，不属于任何插件，所以数据落在 `$MICA_HOME/session-tags.json`：
 * 宿主第一次需要显示标签时就写出预置的三个标签。文件一旦存在就完全由用户维护——删空、
 * 改名、手改坏掉都原样保留，删空之后也不会再长回来。
 *
 * 内置化之前这份数据是 `session-tags` 插件写的（`plugin-data/session-tags/` 下同一份结构）：
 * 第一次落盘时把它接过来、再删掉旧目录，用户已经打好的标不会凭空消失，侧栏也不会出现
 * 第二份「标签」菜单。返回是否真的写了。
 */
function seedBuiltinTagsLocked(home) {
  const file = providerFile(home, BUILTIN_TAGS_PROVIDER_ID)
  if (existsSync(file)) return false
  const legacy = sessionAnnotationsPath(home, BUILTIN_TAGS_PROVIDER_ID)
  // 旧插件那份是用户的数据：哪怕标签被删空也原样接过来，不能拿预置默认值顶上。
  const carried = existsSync(legacy) ? readSessionAnnotations(home, BUILTIN_TAGS_PROVIDER_ID) : null
  const data =
    carried ??
    normalizeSessionAnnotations({ name: BUILTIN_TAGS_NAME, options: DEFAULT_BUILTIN_TAGS })
  writeProvider(home, BUILTIN_TAGS_PROVIDER_ID, data)
  // 旧目录搬走之后不再是来源：留着会让侧栏多出一份同名的「标签」。
  if (existsSync(legacy)) rmSync(dirname(legacy), { recursive: true, force: true })
  return true
}

export function seedBuiltinTags(home = micaHome()) {
  const file = providerFile(home, BUILTIN_TAGS_PROVIDER_ID)
  if (existsSync(file)) return false
  const release = acquireProcessLock(`${file}.lock`)
  if (!release) return false
  try {
    if (existsSync(file)) return false
    return seedBuiltinTagsLocked(home)
  } finally {
    release()
  }
}

/** 持锁读内置标签（文件不存在就按规则先落盘）。 */
function readBuiltinTagsLocked(home) {
  seedBuiltinTagsLocked(home)
  return readProvider(home, BUILTIN_TAGS_PROVIDER_ID)
}

/**
 * 内置标签文档（云端同步用）：`read` 给规范字节，`replace` 按哈希做 CAS 写回。
 *
 * 和页面 / 命令走同一把文件锁；哈希对不上（别的进程刚改过）就返回 false，由同步层
 * 下一轮重拉，而不是把刚写进去的内容覆盖掉。
 */
export function createBuiltinTagsDocument(home = micaHome()) {
  const file = providerFile(home, BUILTIN_TAGS_PROVIDER_ID)
  return {
    read() {
      seedBuiltinTags(home)
      return encodeSessionTags(readProvider(home, BUILTIN_TAGS_PROVIDER_ID))
    },
    replace(bytes, expectedHash) {
      const release = acquireProcessLock(`${file}.lock`)
      if (!release) return false
      try {
        const current = encodeSessionTags(readBuiltinTagsLocked(home))
        const hash = createHash('sha256').update(current).digest('hex')
        if (hash !== expectedHash) return false
        const next = decodeSessionTags(bytes)
        writeProvider(home, BUILTIN_TAGS_PROVIDER_ID, next)
        return true
      } finally {
        release()
      }
    }
  }
}

/**
 * 所有提供标记的来源：内置标签在前，插件按 id 排序在后。
 *
 * 每次读都顺手补齐内置标签（幂等、带锁）：第一次打开侧栏就有 待办 / 稍后 / 参考，
 * 不依赖任何插件先跑起来。
 */
export function listSessionAnnotations() {
  const home = micaHome()
  seedBuiltinTags(home)
  return {
    providers: [
      { ...readProvider(home, BUILTIN_TAGS_PROVIDER_ID), pluginId: BUILTIN_TAGS_PROVIDER_ID },
      ...readAllSessionAnnotations(home).filter(
        (provider) => provider.pluginId !== BUILTIN_TAGS_PROVIDER_ID
      )
    ]
  }
}

/** pluginId 会被当成目录名用，必须拦住路径穿越。 */
function assertPluginId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id) return { ok: false, error: '缺少 pluginId' }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || id.includes('..')) {
    return { ok: false, error: 'pluginId 非法' }
  }
  return { ok: true, id }
}

/** 内置标签按需落盘；插件来源只认它自己已经写出的文件。 */
function ensureProvider(home, id) {
  if (id === BUILTIN_TAGS_PROVIDER_ID) seedBuiltinTags(home)
  return existsSync(providerFile(home, id))
}

/**
 * 来源的页面读自己那份色板（标签表）。
 *
 * 页面拿 `counts` 不是为了画点，而是为了告诉用户「这个标签挂在几个会话上」——删之前
 * 得知道自己会摘掉多少东西。
 */
export function readAnnotationOptions({ pluginId } = {}) {
  const checked = assertPluginId(pluginId)
  if (!checked.ok) return { ok: false, error: checked.error }
  const home = micaHome()
  if (!ensureProvider(home, checked.id)) return { ok: false, error: '这个来源还没有标记数据' }
  const data = readProvider(home, checked.id)
  return { ok: true, name: data.name, options: data.options, counts: annotationCounts(data) }
}

/**
 * 整份替换色板（标签表的增删改都走这一条）。
 *
 * 宿主不判断「加得对不对、多了几个」——那是来源自己的规则。这里只保证三件事：跨进程
 * 互斥、按通用结构归一化（超长、非法颜色、重复 id 由 `normalizeSessionAnnotations` 收口）、
 * 删掉的项**同时**从会话归属里摘掉（否则文件里会留下永远画不出来的死 id）。
 */
export function replaceAnnotationOptions({ pluginId, options } = {}) {
  const checked = assertPluginId(pluginId)
  if (!checked.ok) return { ok: false, error: checked.error }
  if (!Array.isArray(options)) return { ok: false, error: 'options 必须是数组' }
  const home = micaHome()
  if (!ensureProvider(home, checked.id)) return { ok: false, error: '这个来源没有提供会话标记' }

  const release = acquireProcessLock(`${providerFile(home, checked.id)}.lock`)
  if (!release) return { ok: false, error: '其他会话正在更新标记，稍后重试' }
  try {
    const data = readProvider(home, checked.id)
    const next = normalizeSessionAnnotations({ ...data, options })
    const known = new Set(next.options.map((option) => option.id))
    const assignments = {}
    for (const [sessionId, ids] of Object.entries(next.assignments)) {
      const kept = ids.filter((id) => known.has(id))
      if (kept.length > 0) assignments[sessionId] = kept
    }
    writeProvider(home, checked.id, { ...next, assignments })
    notifyAnnotationsChanged(checked.id)
    scheduleSyncIfBuiltin(checked.id)
    return {
      ok: true,
      name: next.name,
      options: next.options,
      counts: annotationCounts({ ...next, assignments }),
      // 整份写回后把最新来源一起交回去：侧栏右键菜单据此立刻重画（删掉的项同时已摘掉归属）。
      providers: listSessionAnnotations().providers
    }
  } finally {
    release()
  }
}

/** `on` 明确给了就按它来（同一项连点两下不会因为异步乱序打反），没给才当 toggle。 */
function applyAnnotation(data, sessionId, optionId, on) {
  if (typeof on !== 'boolean') return toggleSessionAnnotation(data, sessionId, optionId)
  const current = annotationsOf(data, sessionId)
  const next = on
    ? current.includes(optionId) ? current : [...current, optionId]
    : current.filter((item) => item !== optionId)
  return setSessionAnnotations(data, sessionId, next)
}

/**
 * 切换某个会话上的一个 option。
 *
 * 只接受「文件已经存在且来源声明过这个 option」的情况：拼错的 pluginId / optionId 直接拒绝，
 * 免得在 `plugin-data/` 下凭客户端输入创建出目录来。
 */
export function setSessionAnnotation({ pluginId, sessionId, optionId, on } = {}) {
  const home = micaHome()
  const checked = assertPluginId(pluginId)
  if (!checked.ok) return { ok: false, error: checked.error }
  const id = checked.id
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  const option = typeof optionId === 'string' ? optionId.trim() : ''
  if (!session || !option) return { ok: false, error: '缺少 sessionId / optionId' }
  if (!ensureProvider(home, id)) return { ok: false, error: '这个来源没有提供会话标记' }

  // 和来源自己的命令共用同一把跨进程锁：两边都先读再写，否则后写的一方会覆盖另一方的修改。
  const release = acquireProcessLock(`${providerFile(home, id)}.lock`)
  if (!release) return { ok: false, error: '其他会话正在更新标记，稍后重试' }
  try {
    const data = readProvider(home, id)
    if (!data.options.some((item) => item.id === option))
      return { ok: false, error: '未知的标记项' }

    writeProvider(home, id, applyAnnotation(data, session, option, on))
    scheduleSyncIfBuiltin(id)
    return { ok: true, providers: listSessionAnnotations().providers }
  } finally {
    release()
  }
}

/**
 * 给会话挂上内置标签（按 id 或显示名匹配，找不到的自动新建）。
 *
 * 定时任务派发的会话在第一轮带出真实 sessionId 后由宿主自动打上默认标签；和右键打标、
 * CLI `--tag` 共用 `applySessionTags` 与同一把文件锁。写入后广播 `annotations:changed`
 * 让侧栏立即重读，云端模式下再排一次推送（同步层负责合并与 CAS）。
 */
export function applyBuiltinSessionTags({ sessionId, tags } = {}) {
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  const requested = Array.isArray(tags)
    ? tags.map((tag) => String(tag ?? '').trim()).filter(Boolean)
    : []
  if (!session) return { ok: false, error: '缺少 sessionId' }
  if (requested.length === 0) return { ok: true, resolved: [] }
  const home = micaHome()
  const release = acquireProcessLock(`${providerFile(home, BUILTIN_TAGS_PROVIDER_ID)}.lock`)
  if (!release) return { ok: false, error: '其他进程正在更新会话标签，稍后重试' }
  try {
    const data = readBuiltinTagsLocked(home)
    const applied = applySessionTags(data, session, requested)
    if (!applied.ok) return applied
    writeProvider(home, BUILTIN_TAGS_PROVIDER_ID, applied.data)
    notifyAnnotationsChanged(BUILTIN_TAGS_PROVIDER_ID)
    scheduleSyncIfBuiltin(BUILTIN_TAGS_PROVIDER_ID)
    return { ok: true, resolved: applied.resolved, created: applied.created }
  } finally {
    release()
  }
}
