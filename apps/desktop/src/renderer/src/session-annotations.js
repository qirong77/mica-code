/**
 * 会话标记（侧栏行尾徽标 / 右键二级菜单）：标签是内置的那一份，插件也能挂自己的。
 *
 * 页面不知道「标签」这个概念：它只知道每个来源（见 mica-plugin 的 sessionAnnotations）
 * 声明了一组「选项 = id + 名字 + 颜色」，并把它们挂到会话上——内置标签是其中一个来源，
 * 插件写同一份文件就是另一个来源。侧栏只负责把选项画成与 subagent 徽标同款的行尾小胶囊
 * （底色是选项的颜色）、把选项收进以来源名命名的二级菜单（选项打勾、末尾「添加…」、
 * 每行可删），语义由来源决定。
 */

/** 行尾最多画几枚标签徽标：再多会把标题挤没，剩下的折成 +N。 */
const MAX_VISIBLE_DOTS = 2

/** 新增选项时依次取用的颜色（旧版标签页同一组色板，明暗主题上都看得清）。 */
export const ANNOTATION_COLOR_PALETTE = [
  '#FF3B30',
  '#FF9500',
  '#FFCC00',
  '#28CD41',
  '#007AFF',
  '#AF52DE',
  '#8E8E93',
  '#FF2D55',
  '#00C7BE',
  '#30B0C7',
  '#FF6482',
  '#A2845E'
]

/** 与宿主的 normalizeSessionAnnotations 对齐：一个来源最多 24 项、名字最多 24 字。 */
export const MAX_ANNOTATION_OPTIONS = 24
export const MAX_ANNOTATION_LABEL = 24

/** 一个会话上挂着的所有标记，按插件顺序、插件内选项顺序摊平。 */
export function annotationBadges(providers, sessionId) {
  if (!sessionId) return []
  const badges = []
  for (const provider of providers || []) {
    const ids = provider?.assignments?.[sessionId]
    if (!Array.isArray(ids) || !ids.length) continue
    for (const option of provider.options || []) {
      if (!ids.includes(option.id)) continue
      badges.push({
        key: `${provider.pluginId}:${option.id}`,
        // 插件可以把名字留空（表示「还没命名」），这时退回 id。
        label: option.label || option.id,
        color: option.color,
        providerName: provider.name || provider.pluginId
      })
    }
  }
  return badges
}

export function visibleBadges(badges) {
  return badges.slice(0, MAX_VISIBLE_DOTS)
}

export function hiddenBadgeCount(badges) {
  return Math.max(0, badges.length - MAX_VISIBLE_DOTS)
}

/**
 * 右键菜单里的标记项：每个提供者一项（名字来自 provider.name），悬停展开二级菜单。
 *
 * 二级菜单里先是全部选项（名字旁边画自己的颜色、已挂上的打勾，动作名带插件和选项 id：
 * `annotation:<pluginId>:<optionId>`），最后一项是「添加…」。选项行带 `pluginId` /
 * `optionId` / `removeLabel`，供菜单渲染删除按钮；空 options 的提供者也保留——用户把
 * 标签全删之后仍要能从同一处再添回来。
 */
export function annotationMenuItems(providers, sessionId) {
  if (!sessionId) return []
  const items = []
  for (const provider of providers || []) {
    if (!provider?.pluginId) continue
    const name = provider.name || provider.pluginId
    const assigned = new Set(provider.assignments?.[sessionId] || [])
    const options = Array.isArray(provider.options) ? provider.options : []
    const rows = options.map((option) => {
      const label = option.label || option.id
      return {
        action: `annotation:${provider.pluginId}:${option.id}`,
        label,
        dot: option.color,
        checked: assigned.has(option.id),
        pluginId: provider.pluginId,
        optionId: option.id,
        removeLabel: `删除${name}「${label}」`
      }
    })
    if (rows.length) rows.push('separator')
    rows.push({
      action: `annotation-add:${provider.pluginId}`,
      label: `添加${name}…`,
      add: true,
      pluginId: provider.pluginId
    })
    items.push({
      action: `annotation-group:${provider.pluginId}`,
      label: name,
      icon: 'tags',
      pluginId: provider.pluginId,
      submenu: rows
    })
  }
  return items
}

/** `annotation:<pluginId>:<optionId>` → { pluginId, optionId }；不是标记项返回 null。 */
export function parseAnnotationAction(action) {
  if (typeof action !== 'string' || !action.startsWith('annotation:')) return null
  const rest = action.slice('annotation:'.length)
  const split = rest.indexOf(':')
  if (split <= 0) return null
  const pluginId = rest.slice(0, split)
  const optionId = rest.slice(split + 1)
  if (!optionId) return null
  return { pluginId, optionId }
}

/** 点一下是挂上还是摘掉，取决于它当前是否已经挂着——菜单里画的那个勾就来自同一份数据。 */
export function toggleTarget(providers, sessionId, { pluginId, optionId }) {
  const provider = (providers || []).find((item) => item?.pluginId === pluginId)
  const on = !(provider?.assignments?.[sessionId] || []).includes(optionId)
  return { pluginId, optionId, on }
}

/** 选项名：去掉控制字符、收拢空白、最多 24 字（与宿主的归一化一致）。空串表示无效输入。 */
export function cleanAnnotationLabel(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ANNOTATION_LABEL)
}

/**
 * 新增一个选项：算出整份新 options 与分配给它的 id / 颜色。
 *
 * 校验（空名字、重名、上限）在这里一次做完，返回 `error` 就表示没改成；宿主那侧还会再
 * 归一化一遍，所以这里给的值永远在宿主接受的范围内。新选项追加在末尾，顺序就是徽标
 * 与菜单的显示顺序，同一组标签在任何会话上都按同一个顺序出现。
 */
export function planAddAnnotationOption(provider, rawLabel) {
  const options = Array.isArray(provider?.options) ? provider.options : []
  const label = cleanAnnotationLabel(rawLabel)
  if (!label) return { error: '名称不能为空' }
  const key = label.toLowerCase()
  if (options.some((option) => String(option.label || option.id).toLowerCase() === key)) {
    return { error: `已经有「${label}」了` }
  }
  if (options.length >= MAX_ANNOTATION_OPTIONS) {
    return { error: `最多 ${MAX_ANNOTATION_OPTIONS} 个，先删掉几个不再用的` }
  }
  const taken = new Set(options.map((option) => option.id))
  let index = 1
  while (taken.has(`opt-${index}`)) index += 1
  const id = `opt-${index}`
  const usedColors = new Set(options.map((option) => String(option.color || '').toUpperCase()))
  const color =
    ANNOTATION_COLOR_PALETTE.find((value) => !usedColors.has(value)) ||
    ANNOTATION_COLOR_PALETTE[options.length % ANNOTATION_COLOR_PALETTE.length]
  return { id, options: [...options, { id, label, color }] }
}

/** 删除一个选项：返回去掉它之后的整份 options（宿主会把归属里的残留 id 一并摘掉）。 */
export function planRemoveAnnotationOption(provider, optionId) {
  const options = Array.isArray(provider?.options) ? provider.options : []
  return { options: options.filter((option) => option.id !== optionId) }
}

/** 这个选项挂在多少个会话上（删除前告诉用户会摘掉多少东西）。 */
export function annotationOptionUsage(provider, optionId) {
  if (!optionId) return 0
  return Object.values(provider?.assignments || {}).filter(
    (ids) => Array.isArray(ids) && ids.includes(optionId)
  ).length
}
