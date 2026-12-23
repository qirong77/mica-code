import { useMemo } from 'react'
import { usePluginsDetails } from './plugins-details'
import { copyText } from './transport'

/**
 * 会话右键菜单里的插件动作（清单 `desktop.sessionMenu`）。
 *
 * 和会话标记（`session-annotations.js`，内置标签与插件来源共用）是两回事：那是**数据**，
 * 宿主按来源给的色槽画点；
 * 这里是**动作**——插件要真的跑一段自己的代码，把结果交回来（典型是剪贴板里的文本）。
 *
 * 菜单项来自清单，所以右键时同步就能画出来；点了才去会话的常驻 host 转发动作，插件在
 * 那边执行。宿主不认识任何具体插件，它只知道「插件 id + 动作 id」。
 */

/** 动作 id 在菜单里的编码：`session-menu:<pluginId>:<action>`。 */
const PREFIX = 'session-menu:'

/**
 * 菜单项列表。与其它插件数据一样复用配置页那份 `readPluginsDetails`：它已经把官方插件
 * 与用户插件合流、带启用状态——停用的插件不该在右键里留一条点不动的项。
 *
 * `surface` 是**这一处**右键菜单（`sidebar` 侧栏会话行 / `chat` 主会话区）：清单里写了
 * `surface` 的项只出现在那一处，省略的两处都出。不传不过滤，只给测试与「全都要」的调用方用。
 */
export function sessionMenuPluginItems(plugins, surface = null) {
  const items = []
  for (const plugin of Array.isArray(plugins) ? plugins : []) {
    if (plugin?.state !== 'enabled') continue
    const menu = Array.isArray(plugin.desktopSessionMenu) ? plugin.desktopSessionMenu : []
    for (const entry of menu) {
      const label = typeof entry?.label === 'string' ? entry.label.trim() : ''
      const action = typeof entry?.action === 'string' ? entry.action.trim() : ''
      if (!label || !action) continue
      // 只对某一处生效的项：两处共用这份清单，过滤必须在这里做，否则同一项会在别处出现。
      if (surface && entry?.surface && entry.surface !== surface) continue
      // 清单里声明的摆位要一路带到菜单构建那一层：`top` 进菜单最上方（会话压缩这类
      // 和当前会话直接相关的动作），省略就是宿主自己的项之后。
      const position = entry?.position === 'top' ? 'top' : entry?.position === 'bottom' ? 'bottom' : ''
      // 图标按行取：一个插件常常有好几项（快速压缩 / 模型压缩），共用插件图标就分不出
      // 哪一行是哪件事。只传名字——名字怎么变成组件是页面的事，宿主不认识具体插件。
      const icon =
        (typeof entry?.icon === 'string' && entry.icon.trim()) ||
        (typeof plugin.icon === 'string' ? plugin.icon.trim() : '')
      items.push({
        action: `${PREFIX}${plugin.id}:${action}`,
        label,
        pluginId: plugin.id,
        pluginAction: action,
        ...(icon ? { icon } : {}),
        ...(position ? { position } : {})
      })
    }
  }
  return items
}

/** 某一处右键菜单（`sidebar` / `chat`）该有的插件项。 */
export function useSessionMenuPlugins(surface) {
  const plugins = usePluginsDetails()
  // 插件列表是缓存的，菜单项只在它变化时重算：右键是同步交互，不能每次都摊一遍。
  return useMemo(() => sessionMenuPluginItems(plugins, surface), [plugins, surface])
}

/** `session-menu:<pluginId>:<action>` → { pluginId, pluginAction }；不是插件项返回 null。 */
export function parseSessionMenuAction(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return null
  const rest = value.slice(PREFIX.length)
  // 插件 id 里不会出现 `:`（清单格式限制了字符集），所以第一个冒号就是分隔点。
  const split = rest.indexOf(':')
  if (split <= 0) return null
  const pluginId = rest.slice(0, split)
  const action = rest.slice(split + 1)
  if (!action) return null
  return { pluginId, pluginAction: action }
}

/**
 * 跑一个插件菜单项，把结果折成「一句话」交给调用方显示。
 *
 * 两个使用点（侧栏会话行、对话区）共用这一份：动作怎么转发、什么算失败、剪贴板写失败
 * 怎么算，都不能各写一遍——否则同一个插件在两个入口表现不一样。
 *
 * `run` / `copy` 只为测试注入：默认是页面的 `sessionMenuRun` 与 `copyText`。
 */
export async function runSessionMenuPluginAction({ item, target = {}, run, copy } = {}) {
  const pluginId = item?.pluginId
  const pluginAction = item?.pluginAction
  if (!pluginId || !pluginAction) return { ok: false, message: '插件动作无效' }
  const invoke = run || ((payload) => window.mica.chat.sessionMenuRun(payload))
  const writeClipboard = copy || ((text) => copyText(text))
  let result
  try {
    result = await invoke({
      id: target.id || null,
      pluginId,
      action: pluginAction,
      sessionId: target.sessionId || null,
      cwd: target.cwd || null
    })
  } catch (error) {
    return { ok: false, message: `插件动作失败：${error?.message || error}` }
  }
  if (result?.ok === false) return { ok: false, message: result.error || '插件动作失败' }
  const text = typeof result?.copyText === 'string' ? result.copyText : ''
  if (text) {
    const copied = await writeClipboard(text)
    if (copied === false) {
      return { ok: false, message: '复制失败：剪贴板不可用' }
    }
    return { ok: true, message: result.message || '已复制到剪贴板' }
  }
  if (result?.message) return { ok: true, message: result.message }
  return { ok: false, message: '插件没有返回内容' }
}

/** 菜单关闭后立即显示进度，结果回包后原位更新，而不是长时间看起来没有反应。 */
export async function runSessionMenuPluginActionWithNotice({
  item,
  appendNotice,
  updateNotice,
  onPendingChange,
  ...options
}) {
  const noticeId = appendNotice(`正在${item?.label || '执行插件动作'}…`, 'info', 'running')
  onPendingChange?.(noticeId, true)
  try {
    const result = await runSessionMenuPluginAction({ item, ...options })
    updateNotice(noticeId, result.message, result.ok ? 'info' : 'error', result.ok ? 'success' : 'error')
    return result
  } finally {
    onPendingChange?.(noticeId, false)
  }
}

/**
 * 压缩回推的新历史替换当前消息时，保留尚未收到动作结果的那条进度通知。
 *
 * `persisted` 是重载回来的历史行：插件自己往会话里写了一条同文的 notice（压缩会把
 * 「压掉了多少」落成会话记录），本地那条进度行就没必要再并排留着——它只是同一条结果
 * 的临时版本。
 */
export function retainPendingMenuNotices(messages, pendingIds, persisted = []) {
  const kept = messages.filter((message) => message.queued || pendingIds.has(message.id))
  if (kept.length === 0 || persisted.length === 0) return kept
  const recorded = new Set(
    persisted.filter((row) => row?.kind === 'notice' && row.text).map((row) => row.text)
  )
  if (recorded.size === 0) return kept
  return kept.filter((message) => !(message.kind === 'notice' && recorded.has(message.text)))
}

/**
 * 一次历史重载之后，本地菜单 notice 的归宿。
 *
 * `retained` 是「动作已经回包、但还没被历史确认」的 id：重载里已经有同文 notice
 * 就放手（页面用持久化那条），没有就继续留着——压缩这类动作的重载与回包没有
 * 先后保证，动作先回包时把它丢掉，晚到的重载就会让结果提示凭空消失。
 *
 * 返回下一次 `messages` 的尾部行；同时把 `retained` 里已经落定的 id 删掉。
 */
export function settleRetainedMenuNotices(messages, pendingIds, retained, persisted = []) {
  const recorded = new Set(
    (Array.isArray(persisted) ? persisted : [])
      .filter((row) => row?.kind === 'notice' && row.text)
      .map((row) => row.text)
  )
  for (const id of [...(retained || [])]) {
    const message = messages.find((row) => row?.id === id)
    if (!message || (message.kind === 'notice' && recorded.has(message.text))) retained.delete(id)
  }
  const keep = new Set([...(pendingIds || []), ...(retained || [])])
  return retainPendingMenuNotices(messages, keep, persisted)
}

/**
 * Merge a history replacement without dropping a menu action that is still local.
 *
 * A restore/replay/follow response is authoritative for persisted rows, but it is
 * not authoritative for the short-lived progress/result row created by the page.
 * Keep only explicitly tracked menu rows (and queued user rows); never use a
 * command as the identity here, because an older persisted compression notice can
 * have the same command as the action currently in flight.
 */
export function mergeMenuNotices(messages, next, pendingIds, retained, persisted = next) {
  const rows = Array.isArray(next) ? next : []
  const persistedRows = Array.isArray(persisted) ? persisted : rows
  const kept = settleRetainedMenuNotices(messages, pendingIds, retained, persistedRows)
  const ids = new Set(rows.map((row) => row?.id).filter(Boolean))
  const texts = new Set(rows.filter((row) => row?.kind === 'notice' && row.text).map((row) => row.text))
  return [
    ...rows,
    ...kept.filter(
      (row) => !ids.has(row?.id) && !(row?.kind === 'notice' && row.text && texts.has(row.text))
    )
  ]
}
