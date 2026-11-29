/**
 * 远程工作区（人在这台、活让另一台干）在界面这一侧的纯逻辑。
 *
 * 通道、落盘、B 的轮次都在插件后端（`launcher.js`）；这里只回答五件事：
 * 这份状态能不能发、这句话属于哪条会话、事件流怎么画成行、选择题要什么形状、
 * 那几个「只在那台电脑上做」的动作（提交 / 压缩）现在能不能触发。
 * 全是纯函数，放在插件目录里——界面只是它的调用方，换一个宿主也不用改。
 *
 * 四条与对端约定绑死的规则：
 * 1. `remotePoll` 的 `events` 是**对端那次状态的有界完整快照**：同一 `seq` 的内容会
 *    被持续替换（也会回滚），所以每次拿到的就是「现在那条会话长什么样」，整份替换、
 *    不累积、不按 `seq` 丢更新。
 * 2. `status.pending` 是 B 已确认的轮次 id：中止、回答、正在编辑都用它，不另编一个。
 * 3. `remoteSend` 的 `requestId` 是幂等键：没收到确认（`awaitingConfirmation`）时界面
 *    要如实说「等待执行端确认」，重试用同一个 id。
 * 4. `status.actions` 是已连接的那台电脑**支持哪些动作**，`status.operation` 是那台电脑
 *    手上那个动作的进度。两者都由执行端说，这边不猜；`remoteAction` 用同一个 `requestId`
 *    作为幂等键，回包与 `remotePoll` 是同一份状态。
 * 5. 每次远程调用都带**目标三件**（`conversationId` + `deviceId` + `cwd`），执行端逐项
 *    校验：同一个 id 换过目录、深链把 id 与目录拼错，都不是「同一条会话」。所以回包也按
 *    三件对齐（`remoteStatusFitsRoute`），对不上的既不显示也不拿去发消息。
 */

/** 路由里代表「远程工作区」的那个值；空表示插件页的默认视图（同步状态）。 */
export const REMOTE_VIEW = 'remote'

const TURN_TYPES = new Set([
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.aborted',
  'error',
  'item.started',
  'item.updated',
  'item.completed',
  'message.delta',
  'agent.delta',
  'reasoning.delta',
  'token_count',
  'usage',
])

const ITEM_KINDS = new Map([
  ['agent_message', 'agent'],
  ['reasoning', 'reasoning'],
  ['command_execution', 'command'],
  ['mcp_tool_call', 'command'],
  ['error', 'error'],
])

/** 一次发送的幂等键。重试用同一个（调用方把它记下来），对端据此去重。 */
export function newRequestId() {
  const randomUUID = globalThis.crypto?.randomUUID
  if (typeof randomUUID === 'function') {
    try {
      const id = randomUUID.call(globalThis.crypto)
      if (typeof id === 'string' && id) return id
    } catch {
      // 少数环境里 randomUUID 存在但不可用（非安全上下文），退回下面那个串
    }
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 深链参数 → 这个页面的路由。只认自己写得出来的四个键，别的查询串原样留在地址里。 */
export function remoteRouteFromSearch(search) {
  const raw = search && typeof search === 'object' ? search : {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  return {
    view: text(raw.view) === REMOTE_VIEW ? REMOTE_VIEW : '',
    conversationId: text(raw.conversationId),
    deviceId: text(raw.deviceId),
    cwd: text(raw.cwd),
  }
}

/** 路由 → `api.page.setSearch` 的参数；空值不写进地址。 */
export function remoteSearchFor(route) {
  const source = route && typeof route === 'object' ? route : {}
  const search = {}
  if (source.view) search.view = String(source.view)
  if (source.conversationId) search.conversationId = String(source.conversationId)
  if (source.deviceId) search.deviceId = String(source.deviceId)
  if (source.cwd) search.cwd = String(source.cwd)
  return search
}

/**
 * 路由里的目标三件：哪条会话、哪台电脑、哪个目录。
 *
 * 深链把这三件分开写在地址里（`?view=remote&conversationId=…&deviceId=…&cwd=…`），
 * 每次远程调用也都把三件一起带上——执行端严格校验，不认「id 对上了就是它」。
 * 缺一件就返回 null：缺的链接要人回去重新选，不靠猜补一个。
 */
export function remoteRouteTarget(route) {
  const value = (candidate) => (typeof candidate === 'string' ? candidate.trim() : '')
  const conversationId = value(route?.conversationId)
  const deviceId = value(route?.deviceId)
  const cwd = value(route?.cwd)
  if (!conversationId || !deviceId || !cwd) return null
  return { conversationId, deviceId, cwd }
}

/** 两份目标是不是同一条会话的同一处（任一份缺件都算不是）。 */
export function sameRemoteTarget(a, b) {
  if (!a || !b) return false
  return a.conversationId === b.conversationId && a.deviceId === b.deviceId && a.cwd === b.cwd
}

/**
 * 回来的状态和当前路由哪里对不上；`null` = 对得上。
 *
 * 只看 `conversationId` 不够：同一个 id 可能被按另一个目录重放（会话换了目录，或深链把
 * id 与 cwd 拼错），那份状态既不该显示，也不该拿去发消息。`route` 也接受字符串（只比
 * 会话 id 的老调用点）与空路由（人在目录选择面：带会话 id 的状态一律不认）。
 *
 * 没有 `conversationId` 的状态（例如「打不开」这种整份失败）不属于任何一条会话，不算冲突。
 */
export function remoteRouteMismatch(status, route) {
  if (!status || typeof status !== 'object') return null
  const conversationId = typeof status.conversationId === 'string' ? status.conversationId : ''
  if (!conversationId) return null
  const expected = route && typeof route === 'object' ? route : { conversationId: typeof route === 'string' ? route : '' }
  const value = (candidate) => (typeof candidate === 'string' ? candidate.trim() : '')
  const wantConversationId = value(expected.conversationId)
  if (wantConversationId !== conversationId) {
    return { field: 'conversationId', expected: wantConversationId, actual: conversationId }
  }
  const wantDeviceId = value(expected.deviceId)
  const actualDeviceId = value(status.deviceId)
  if (wantDeviceId && actualDeviceId && wantDeviceId !== actualDeviceId) {
    return { field: 'deviceId', expected: wantDeviceId, actual: actualDeviceId }
  }
  const wantCwd = value(expected.cwd)
  const actualCwd = value(status.cwd)
  if (wantCwd && actualCwd && wantCwd !== actualCwd) {
    return { field: 'cwd', expected: wantCwd, actual: actualCwd }
  }
  return null
}

/** 这份状态算不算这条路由的（迟到、串话、同 id 另一个目录都会被挡下）。 */
export function remoteStatusFitsRoute(status, route) {
  if (!status || typeof status !== 'object') return false
  return remoteRouteMismatch(status, route) === null
}

/**
 * 迟到回包的闸门。
 *
 * 每次请求发出时 `begin()` 拿一个递增的号，回包时 `accept()` 判断要不要落地：
 * - 状态不是这条路由的（换了会话、同 id 另一个目录、已经回到目录选择）→ 丢掉；
 * - 号比已经落地的那次小 → 被后来者追上了，丢掉（界面留着更新的那份状态）。
 *
 * `active` 是当前路由（`{conversationId, deviceId, cwd}`）；只传 conversationId 的
 * 老调用点照旧只比那一个。不看时间戳：同一毫秒里发出的两次请求靠号就能排序。
 */
export function createRemoteGate() {
  let issued = 0
  let applied = 0
  return {
    begin() {
      issued += 1
      return issued
    },
    accept(token, status, active) {
      if (!Number.isFinite(token)) return false
      if (!remoteStatusFitsRoute(status, active)) return false
      if (token <= applied) return false
      applied = token
      return true
    },
  }
}

/**
 * 设备列表 → 可以直接画的一组行。
 *
 * `paired` 是这台机器配过对的电脑（带它授权过的目录），`devices` 是同空间里能看见的
 * 电脑；后者里没配过对的只用来显示在线状态并给一个配对入口。两边都提到同一台时以
 * `paired` 为准，在线状态取 `devices` 里的实时值。
 */
export function remoteDeviceRows(payload) {
  const devices = Array.isArray(payload?.devices) ? payload.devices : []
  const paired = Array.isArray(payload?.paired) ? payload.paired : []
  const live = new Map()
  for (const device of devices) {
    const deviceId = typeof device?.deviceId === 'string' ? device.deviceId : ''
    if (deviceId) live.set(deviceId, device)
  }
  const rows = []
  const seen = new Set()
  for (const entry of paired) {
    const deviceId = typeof entry?.deviceId === 'string' ? entry.deviceId : ''
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    const device = live.get(deviceId) ?? {}
    rows.push({
      deviceId,
      name: entry?.name || device?.name || deviceId.slice(0, 8),
      online: device.online === true,
      paired: true,
      workspaces: uniqueStrings(entry.workspaces),
    })
  }
  for (const device of devices) {
    const deviceId = typeof device?.deviceId === 'string' ? device.deviceId : ''
    if (!deviceId || seen.has(deviceId)) continue
    seen.add(deviceId)
    rows.push({
      deviceId,
      name: device?.name || deviceId.slice(0, 8),
      online: device?.online === true,
      paired: false,
      workspaces: [],
    })
  }
  // 能进去的排前面，其次在线的：第一行应该就是「现在能用的那台」。
  rows.sort((a, b) => Number(b.paired) - Number(a.paired) || Number(b.online) - Number(a.online))
  return rows
}

function uniqueStrings(values) {
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

/**
 * 最近对话：默认全部（新的在前），给了电脑 / 目录就只留那一条线上的。
 *
 * 设备离线时这份列表仍然有用——它是「刚才那条会话在哪」，不必等对方上线才发现。
 */
export function remoteRecentsFor(recent, deviceId = '', cwd = '') {
  const rows = Array.isArray(recent) ? recent : []
  return rows.filter((row) => {
    if (!row || typeof row.conversationId !== 'string' || !row.conversationId) return false
    if (deviceId && row.deviceId !== deviceId) return false
    if (cwd && row.cwd !== cwd) return false
    return true
  })
}

/** `remoteDevices` 上带着的错误（多半是同步服务连不上），配合离线时的最近历史一起显示。 */
export function remoteCatalogError(payload) {
  const error = payload?.error
  if (!error) return ''
  return typeof error === 'string' ? error : String(error?.message ?? error)
}

/** 一份 `turn.*` 载荷里包着的事件：`turn.events` 是批量，`turn.event` 是单条。 */
function eventsOf(payload) {
  if (!payload || typeof payload !== 'object') return []
  if (payload.kind === 'turn.events') return Array.isArray(payload.events) ? payload.events : []
  if (payload.kind === 'turn.event') return payload.event ? [payload.event] : []
  return []
}

/** 事件里带的条目：`{ type: 'item.updated', item }` 与裸条目（扁平 `item.updated`）都认。 */
function itemOf(event) {
  if (!event || typeof event !== 'object') return null
  if (event.item && typeof event.item === 'object') return event.item
  const type = typeof event.type === 'string' ? event.type : ''
  if (typeof event.id === 'string' && event.id && !TURN_TYPES.has(type)) return event
  return null
}

function itemText(item) {
  if (typeof item.text === 'string') return item.text
  if (typeof item.message === 'string') return item.message
  if (typeof item.command === 'string') return item.command
  return ''
}

/** 一条条目 → 一行；没有可读内容的条目返回 null（空行只会让流看起来卡住了）。 */
function itemRow(item, key) {
  const status = typeof item.status === 'string' ? item.status : ''
  if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
    const label = typeof item.command === 'string' && item.command ? item.command : item.name || '（命令）'
    const parts = []
    if (status) parts.push(status)
    if (typeof item.exit_code === 'number') parts.push(`退出码 ${item.exit_code}`)
    if (item.error?.message) parts.push(String(item.error.message))
    const failed = status === 'failed' || Boolean(item.error)
    return {
      key,
      kind: failed ? 'error' : 'command',
      text: failed && !item.command ? String(item.error?.message || '命令失败') : String(label),
      sub: [parts.join(' · '), item.aggregated_output].filter(Boolean).join('\n'),
    }
  }
  const row = { key, kind: ITEM_KINDS.get(String(item.type)) ?? 'notice', text: itemText(item) }
  if (!row.text && item.error?.message) row.text = String(item.error.message)
  return row.text ? row : null
}

/**
 * 事件流（对端给的那份**完整快照**）→ 对话行。
 *
 * 键决定「更新同一行」还是「新起一行」：一条流式回答在 `item.*` 之间换了十几次正文，
 * 界面必须还是一条消息；位置取第一次出现的顺序，所以打字机效果不会让文字跳到末尾。
 * 快照之间不保留任何东西——对端重写（甚至回滚）过的那一版就是这一版。
 *
 * `seq` 是对端给的字符串（`<requestId>:<itemId>`、`<requestId>:user`、`history-3` 之类），
 * 原样当键用：它不是序号，排序也没有意义，只用来认「这一行还是那一行」。
 */
export function remoteRows(events) {
  const rows = []
  const index = new Map()
  const push = (row) => {
    if (!row) return
    if (index.has(row.key)) {
      Object.assign(index.get(row.key), row)
      return
    }
    index.set(row.key, row)
    rows.push(row)
  }
  const list = Array.isArray(events) ? events : []
  list.forEach((entry, position) => {
    const payload = entry?.payload
    if (!payload || typeof payload !== 'object') return
    const seq = typeof entry.seq === 'string' && entry.seq ? entry.seq : `row-${position}`
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
    if (payload.kind === 'turn.local') {
      push({ key: `user:${seq}`, kind: 'user', text: String(payload.text ?? '') })
      return
    }
    if (payload.kind === 'turn.done') {
      const status = typeof payload.status === 'string' ? payload.status : 'ok'
      const failed = status !== 'ok' && status !== 'aborted'
      push({
        key: `done:${seq}`,
        kind: failed ? 'error' : 'done',
        text:
          status === 'ok'
            ? '这一轮完成'
            : status === 'aborted'
              ? '已中止'
              : payload.error || payload.message || '这一轮失败',
      })
      return
    }
    eventsOf(payload).forEach((event, offset) => {
      if (!event || typeof event !== 'object') return
      const type = typeof event.type === 'string' ? event.type : ''
      if (type === 'warning') {
        push({ key: `warning:${seq}:${offset}`, kind: 'notice', text: String(event.message || '') })
        return
      }
      if (type === 'turn.failed' || type === 'error') {
        push({
          key: `error:${seq}:${offset}`,
          kind: 'error',
          text: String(event.message ?? event.error?.message ?? '执行端报错'),
        })
        return
      }
      const item = itemOf(event)
      if (!item) return
      const itemId = typeof item.id === 'string' && item.id ? item.id : `anonymous:${offset}`
      push(itemRow(item, `item:${requestId}:${itemId}`))
    })
  })
  return rows
}

/** 现在能不能往里说话；不能时给出那句该说的话。 */
export function remoteSendBlock(status) {
  if (!status) return '还没连上那台电脑'
  if (status.error) return String(status.error)
  if (status.peerOnline === false) return '那台电脑现在不在线'
  if (status.awaitingConfirmation === true) return '上一句还在等那台电脑确认'
  const maintenance = remoteMaintenance(status)
  // 执行端自己在压这条会话：那几句话会被它一起折进摘要，所以先等它压完
  if (maintenance) return `那台电脑正在${maintenance}，等它结束再说`
  const operation = remoteOperation(status)
  // 压缩正在改写这条会话的历史：这时插进去的一句话会被它一起折成摘要，先等它结束。
  // Commit 只看目录里的 git 变化、不碰会话，所以它跑着的时候照样能说话。
  if (remoteOperationActive(operation) && isRemoteCompactAction(operation.action)) {
    return `正在那台电脑上${remoteActionLabel(operation.action)}，等它结束再说`
  }
  if (status.ready === false) return '那台电脑还在准备这条会话'
  if (status.pending) return '那一轮还在跑，等它结束或者先中止'
  return ''
}

/* ------------------------------------------------------------------ 远程动作 */

/**
 * 远程对话上能触发的动作（「只走远程」的那几个）。
 *
 * 这一层只认识 id 与文案：**支持与否由执行端说**——`status.actions` 是已连接的那台电脑
 * 报上来的动作 id 数组，缺它（旧版执行端）就等于一个都不支持。界面不按「看起来应该支持」
 * 去猜，更不在本机做任何一件事：这几项在那边跑，这边只是发一句请求、看结果。
 */
export const REMOTE_ACTION_IDS = ['commit', 'compact-quick', 'compact-model', 'compact-handoff']

/** 显示名与执行端 / 本机会话菜单用的是同一套说法，不另起一套黑话。 */
export const REMOTE_ACTION_LABELS = {
  commit: 'Commit',
  'compact-quick': '快速压缩',
  'compact-model': '模型压缩',
  'compact-handoff': '交接并压缩',
}

/** 压缩类动作：执行期间不让人再发消息（它要改写的那份历史正在被改写）。 */
const REMOTE_COMPACT_ACTIONS = new Set(['compact-quick', 'compact-model', 'compact-handoff'])

/** `status.operation.status` 的全部取值；别的（旧端、脏数据）一律当「没有操作」。 */
const REMOTE_OPERATION_STATES = new Set(['waiting', 'running', 'ok', 'skipped', 'error', 'uncertain'])

export function remoteActionLabel(action) {
  return REMOTE_ACTION_LABELS[action] ?? ''
}

export function isRemoteCompactAction(action) {
  return REMOTE_COMPACT_ACTIONS.has(action)
}

/** `status.actions` → 这台执行端真正支持的动作，按这边的固定顺序（菜单顺序不跟着对端走）。 */
export function remoteActionsOf(status) {
  const declared = Array.isArray(status?.actions) ? status.actions : []
  return REMOTE_ACTION_IDS.filter((action) => declared.includes(action))
}

/**
 * `status.operation` → 一个说得清楚的形状：`{ requestId, action, state, message }`。
 *
 * `null` 是正常状态（手上没有动作）。认不出来的形状（缺 action、状态下不认识）也当没有，
 * 而不是画一句「undefined 进行中」——执行端升级之前这边就该什么都不显示。
 */
export function remoteOperation(status) {
  const raw = status?.operation
  if (!raw || typeof raw !== 'object') return null
  const action = typeof raw.action === 'string' ? raw.action : ''
  const state = typeof raw.status === 'string' ? raw.status : ''
  if (!action || !REMOTE_OPERATION_STATES.has(state)) return null
  return {
    requestId: typeof raw.requestId === 'string' ? raw.requestId : '',
    action,
    state,
    message: typeof raw.message === 'string' ? raw.message : '',
  }
}

/** 还没结账的动作（投递中 / 进行中）：这段时间里不能再起一个。 */
export function remoteOperationActive(operation) {
  return operation?.state === 'waiting' || operation?.state === 'running'
}

/**
 * 执行端在维护这条会话（现在只有自动压缩：`'压缩'`）。
 *
 * 这是**执行端自己说的**（`status.maintenance`），不是这边按时间或轮次猜的：那段时间里
 * 它不接受新输入，也不该被人再点一次压缩。Commit 照旧——它只看目录里的 git 变化。
 */
export function remoteMaintenance(status) {
  const value = status?.maintenance
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** 一条操作 → 界面上那一行：投递中 / 进行中 / 最终结果。 */
export function remoteOperationText(operation) {
  if (!operation) return ''
  const label = remoteActionLabel(operation.action) || '远程动作'
  if (operation.state === 'waiting') return `${label}：已交给那台电脑，等它接手`
  if (operation.state === 'running') return `${label}进行中…`
  if (operation.state === 'ok') return operation.message || `${label}完成`
  if (operation.state === 'skipped') return operation.message || `${label}未执行`
  if (operation.state === 'error') return operation.message ? `${label}失败：${operation.message}` : `${label}失败`
  // uncertain：执行端自己也不知道那一下到底做完了没有，这边不能替它编一个结论
  return operation.message
    ? `${label}结果不确定：${operation.message}`
    : `${label}结果不确定，去那台电脑上看一眼`
}

/** 那一行该用什么颜色：成功 / 失败 / 不确定 / 还在跑。 */
export function remoteOperationTone(operation) {
  if (!operation) return ''
  if (operation.state === 'ok') return 'ok'
  if (operation.state === 'skipped') return 'idle'
  if (operation.state === 'error') return 'error'
  if (operation.state === 'uncertain') return 'warn'
  return 'busy'
}

/**
 * 「那一次动作现在到哪了」那一行：`{ text, tone }`，没有就空串（那一行不画）。
 *
 * 两个来源：这边的请求还没回来（`delivering`）只能说「正在交给那台电脑」；回来了就以
 * `operation`（执行端自己报的进度与结论）为准。丢回执与重开走的是同一条路——轮询拿到
 * 的那份状态里就有 `operation`，界面不自己编一个结论。
 */
export function remoteOperationLine({ delivering, operation } = {}) {
  if (delivering) {
    return { text: `${remoteActionLabel(delivering.action) || '远程动作'}：正在交给那台电脑…`, tone: 'busy' }
  }
  if (operation) return { text: remoteOperationText(operation), tone: remoteOperationTone(operation) }
  return { text: '', tone: '' }
}

/**
 * 现在能不能触发这个动作；不能时给出那句该说的话（空串＝可以）。
 *
 * 对着「不能触发」的清单逐条来：还没拿到状态 / 状态属于另一条会话 / 执行端报错 /
 * 离线 / 上一句还没被确认 / 那条会话还没准备好 / 上一个动作还没结束 / 执行端不支持。
 * 压缩还要两条额外前提：真有 `sessionId`（草稿没有历史可压），且那条会话空闲
 * （一轮跑着的时候压会把这一轮拆掉）。Commit 不受这两条限制——它只看目录里的 git
 * 变化、不碰会话，所以一轮跑着也能用，新草稿（还没 `sessionId`）也能用。
 */
export function remoteActionBlock(status, action, conversationId = '') {
  if (!REMOTE_ACTION_IDS.includes(action)) return '不认识这个动作'
  if (!status) return '还没连上那台电脑'
  if (conversationId && status.conversationId !== conversationId) return '这条状态属于另一条会话'
  if (status.error) return String(status.error)
  if (status.peerOnline === false) return '那台电脑现在不在线'
  if (status.awaitingConfirmation === true) return '上一句还在等那台电脑确认'
  if (status.ready === false) return '那台电脑还在准备这条会话'
  if (remoteOperationActive(remoteOperation(status))) return '上一个动作还没结束'
  // 它自己在压：三个压缩项都别再点（Commit 只看 git 变化，照旧可用）
  const maintenance = remoteMaintenance(status)
  if (maintenance && REMOTE_COMPACT_ACTIONS.has(action)) return `那台电脑正在${maintenance}，等它结束再压缩`
  if (!remoteActionsOf(status).includes(action)) return '执行端尚未提供这个动作，请检查插件和版本'
  if (!REMOTE_COMPACT_ACTIONS.has(action)) return ''
  if (!status.sessionId) return '这条会话还没落到那台电脑上，先发一句话'
  if (status.pending) return '那一轮还在跑，等它结束再压缩'
  return ''
}

/** 菜单里的那几行：`{ id, label, disabled, reason }`；`reason` 就是禁用时该说的那句话。 */
export function remoteActionItems(status, conversationId = '') {
  return REMOTE_ACTION_IDS.map((action) => {
    const reason = remoteActionBlock(status, action, conversationId)
    return { id: action, label: remoteActionLabel(action), disabled: Boolean(reason), reason }
  })
}

/**
 * 打开菜单那一刻的目标快照：哪条会话、哪台电脑、哪个目录。
 *
 * 菜单开着的那几秒里路由可能已经换了会话（浮窗尤其容易），这时**不能**拿新的
 * `conversationId` 去发刚才那一下——那等于把动作发给另一条会话。身份三件固定在这里，
 * 执行时只认它；跟当前会话对不上就整条丢掉。
 */
export function remoteActionTarget(route, status) {
  // 目标就是**地址里的那三件**（后端逐项校验）；状态只用来取显示名与 sessionId，而且
  // 必须是这条路由的那一份——对不上的状态不能借它的 sessionId 去操作。
  const target = remoteRouteTarget(route)
  if (!target) return null
  const live = remoteStatusFitsRoute(status, target) ? status : null
  const name = typeof live?.deviceName === 'string' ? live.deviceName.trim() : ''
  return {
    ...target,
    sessionId: typeof live?.sessionId === 'string' ? live.sessionId.trim() : '',
    // 菜单第一行要写清楚「发给哪台、哪个目录」：这是两个字段，不是一个拼好的句子
    machine: name || target.deviceId.slice(0, 8),
    label: remoteTargetLabel(live) || `${target.deviceId} · ${target.cwd}`,
  }
}

/**
 * 菜单目标 → `remoteAction` 的入参（对端约定的那一份，字段顺序也照它写）。
 *
 * 打开菜单后的首轮可能刚绑定真实 sessionId。这时重新打开菜单，使用新的快照。
 */
export function remoteActionRequest(target, action, requestId, sessionId = '') {
  if (!target?.conversationId || !target?.deviceId || !target?.cwd) return null
  if (!REMOTE_ACTION_IDS.includes(action)) return null
  if (typeof requestId !== 'string' || !requestId) return null
  if (target.sessionId !== sessionId) return null
  return {
    conversationId: target.conversationId,
    deviceId: target.deviceId,
    cwd: target.cwd,
    sessionId: target.sessionId,
    requestId,
    action,
  }
}

/**
 * 轮询节奏。
 *
 * 「尽量少常驻轮询」不是把间隔调长就完了：有人在等的那几秒必须快（正在跑、有题要答、
 * 等执行端确认），闲下来就该慢。窗口看不见时最慢——那一刻多刷一次也不会有人看见。
 */
export const REMOTE_POLL_BUSY_MS = 1_200
export const REMOTE_POLL_IDLE_MS = 5_000
export const REMOTE_POLL_HIDDEN_MS = 20_000

export function remotePollDelay(status, hidden = false) {
  if (hidden) return REMOTE_POLL_HIDDEN_MS
  if (!status) return REMOTE_POLL_BUSY_MS
  if (status.peerOnline === false) return REMOTE_POLL_IDLE_MS
  const busy =
    Boolean(status.pending) ||
    Boolean(status.ask) ||
    status.awaitingConfirmation === true ||
    status.ready === false ||
    // 执行端自己在压：压完那句提示要尽快消失
    Boolean(remoteMaintenance(status)) ||
    // 手上的动作（提交 / 压缩）还没结账：它的结果就是下一次轮询要拿的东西
    remoteOperationActive(remoteOperation(status))
  return busy ? REMOTE_POLL_BUSY_MS : REMOTE_POLL_IDLE_MS
}

/** 这一轮在 B 上的 id：中止、回答、正在编辑都带上它（`pending` 就是它）。 */
export function remoteTurnRequestId(status) {
  const pending = status?.pending
  return typeof pending === 'string' ? pending : ''
}

/** 发出去的那句还没被对端确认（可能丢了，也可能还在路上）。 */
export function remoteAwaitingConfirmation(status) {
  return status?.awaitingConfirmation === true
}

/**
 * 对端给的那道题 → `AskDock` 的形状。
 *
 * 对端透传的就是宿主那份 ask（`mica/ask/updated` 的整份快照），字段本来就是 dock 要的，
 * 所以只补两处它必需的默认值：标题兜底、`options` 一定是数组。选项 id 原样留着——
 * 答回去的是这些 id，多补一个对端就认不出来了。
 */
export function remoteAskForDock(ask) {
  if (!ask || typeof ask !== 'object') return null
  if (typeof ask.id !== 'string' || !ask.id) return null
  return {
    ...ask,
    title: typeof ask.title === 'string' && ask.title ? ask.title : '执行端在等你回答',
    options: (Array.isArray(ask.options) ? ask.options : []).filter((option) => option?.id && option?.label),
  }
}

/** 草稿按「哪条会话」分开记：换一条会话不该看到上一条没发出去的话。 */
export function remoteDraftKey(route) {
  const conversationId = typeof route?.conversationId === 'string' ? route.conversationId.trim() : ''
  if (conversationId) return `remote:${conversationId}`
  const deviceId = typeof route?.deviceId === 'string' ? route.deviceId.trim() : ''
  const cwd = typeof route?.cwd === 'string' ? route.cwd.trim() : ''
  return deviceId ? `remote-new:${deviceId}:${cwd}` : 'remote-new'
}

/**
 * 草稿留在**这台机器这个窗口**里：`sessionStorage`，刷新与「返回再进来」都还在，
 * 关掉窗口就没了，也从不参与同步（执行端 B 上看不到 A 的半句话）。
 *
 * 只留短文本：一句话草稿没那么长，超过上限的（多半是误粘了一整份文件）不往存储里塞，
 * 免得把几百 KiB 挂在这个窗口上。存储不可用（隐私模式、配额满）时静默跳过——草稿是
 * 便利，不是功能前提。
 */
export const REMOTE_DRAFT_STORAGE = 'mica.remote-workspace.drafts'
const MAX_DRAFT_CHARS = 8_000
const MAX_DRAFT_KEYS = 40

/** @returns {Record<string, string>} */
export function readRemoteDrafts(storage) {
  try {
    const raw = (storage ?? globalThis.sessionStorage)?.getItem(REMOTE_DRAFT_STORAGE)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const drafts = Object.create(null)
    for (const [key, value] of Object.entries(parsed)) {
      if ((key.startsWith('remote:') || key.startsWith('remote-new:')) && typeof value === 'string' && value && value.length <= MAX_DRAFT_CHARS) drafts[key] = value
    }
    return drafts
  } catch {
    return {}
  }
}

/** 写一条草稿；空文本等于删掉它。返回写完之后的整份草稿（调用方据此只动自己那条）。 */
export function writeRemoteDraft(drafts, key, text, storage) {
  const next = { ...(drafts && typeof drafts === 'object' ? drafts : {}) }
  if (typeof key !== 'string' || !key) return next
  const value = typeof text === 'string' ? text : ''
  if (!value) delete next[key]
  else next[key] = value
  const keys = Object.keys(next)
  if (keys.length > MAX_DRAFT_KEYS) {
    for (const extra of keys.slice(0, keys.length - MAX_DRAFT_KEYS)) delete next[extra]
  }
  try {
    const box = storage ?? globalThis.sessionStorage
    const saved = Object.entries(next).filter(([, draft]) => typeof draft === 'string' && draft.length <= MAX_DRAFT_CHARS)
    if (saved.length) box?.setItem(REMOTE_DRAFT_STORAGE, JSON.stringify(Object.fromEntries(saved)))
    else box?.removeItem(REMOTE_DRAFT_STORAGE)
  } catch {
    // Quota and privacy settings affect persistence only. Keep the user's text editable.
  }
  return next
}

/** 一条状态说清楚「绑定到了哪里」：机器 + 目录，是这块界面的身份行。 */
export function remoteTargetLabel(status) {
  const name = typeof status?.deviceName === 'string' ? status.deviceName.trim() : ''
  const cwd = typeof status?.cwd === 'string' ? status.cwd.trim() : ''
  const machine = name || (typeof status?.deviceId === 'string' ? status.deviceId.slice(0, 8) : '')
  if (!machine) return ''
  return cwd ? `${machine} · ${cwd}` : machine
}

/** 状态行文案：在线 / 准备 / 在跑 / 等确认 / 出错，一句话说清楚现在卡在哪。 */
export function remoteStatusText(status) {
  if (!status) return '正在连接…'
  if (status.error) return String(status.error)
  if (status.peerOnline === false) return '那台电脑不在线'
  if (status.awaitingConfirmation === true) return '等那台电脑确认上一句'
  if (status.ready === false) return '那台电脑还在准备会话'
  const maintenance = remoteMaintenance(status)
  if (maintenance) return `那台电脑正在${maintenance}`
  if (status.pending) return '那一轮还在跑'
  return '空闲，可以说话'
}

/** 目录名最后一段（列表里路径太长，全文进 tooltip）。 */
export function remoteShortPath(path) {
  const text = typeof path === 'string' ? path.trim().replace(/[/\\]+$/, '') : ''
  if (!text) return ''
  const parts = text.split(/[/\\]/)
  return parts[parts.length - 1] || text
}
