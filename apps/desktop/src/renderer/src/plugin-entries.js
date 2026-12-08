import { useEffect, useState } from 'react'
import { readPluginsDetails, usePluginsDetails } from './plugins-details'
import { lazyView } from './lazy-view'

const pageModules = new Map()

/** 整页的入口文案来自清单；只有实际渲染页面时才解析插件代码。 */
export function deferredPluginPage(pluginId, load) {
  if (!pageModules.has(pluginId)) {
    const Page = lazyView(async () => {
      const module = await load()
      return { Page: module?.Page ?? module?.default }
    }, 'Page')
    pageModules.set(pluginId, { Page })
  }
  return pageModules.get(pluginId)
}

/**
 * 插件在桌面端的入口（侧栏一行，或者顶栏的一枚图标按钮）。
 *
 * 两半数据来自两处：文案来自清单的 `desktop.entry`（配置页数据层已经读好了），卡片内容
 * 来自插件自己目录里的 `desktop.jsx`。宿主因此不认识任何具体插件——加一个桌面插件只需
 * 建目录、写清单，这里一行都不用改。
 *
 * `desktop.jsx` 的约定：
 * - `default` 导出卡片组件，props 是 `{ api, onClose }`（api 见 `plugin-host.js`）；
 * - 可选命名导出 `summary(api)`，返回入口行右侧那一行字（例如「本机」），不写就空着。
 *
 * 只有**随包插件**会被收录：页面是构建期打的包，glob 只能看到打包时仓库里存在的文件；
 * 用户插件装在运行时才出现的 `$MICA_HOME/plugins`，页面这边没有它的模块。
 */

// glob 的 key 是匹配到的文件路径，形态跟着构建配置走（alias 解析后可能不是写下的样子），
// 所以按「结尾是 `<插件 id>/desktop.jsx`」取 id，而不是自己拼字符串去查表。
let entryLoaders
function bundledEntryLoaders() {
  if (entryLoaders) return entryLoaders
  const loaders = new Map()
  for (const [key, load] of Object.entries(import.meta.glob('@plugins/*/desktop.jsx'))) {
    const match = /(?:^|\/)([^/]+)\/desktop\.jsx$/.exec(key)
    if (match) loaders.set(match[1], load)
  }
  entryLoaders = loaders
  return loaders
}

/** 某个插件的桌面入口模块加载器；没有 `desktop.jsx` 时返回 null。 */
export function pluginEntryLoader(pluginId) {
  return bundledEntryLoaders().get(pluginId) ?? null
}

/**
 * 当前该画出来的入口。
 *
 * 整页入口只读清单；卡片需要自己的 summary / width，逐个到位即发布，
 * 不让某个插件的慢加载挡住其它入口。整页正文留到打开页面时才加载。
 */
export function usePluginEntries() {
  const [entries, setEntries] = useState([])
  // 启停变化会让这份清单重读：停用的插件入口立刻从侧栏 / 顶栏撤下。
  const plugins = usePluginsDetails()

  useEffect(() => {
    let alive = true
    const loaded = new Map()
    const candidates = plugins.filter(
      (plugin) => plugin?.state === 'enabled' && plugin?.desktopEntry
    )
    setEntries((previous) =>
      previous.filter((entry) => candidates.some((plugin) => plugin.id === entry.id))
    )
    void (async () => {
      await Promise.all(
        candidates.map(async (plugin) => {
          const load = pluginEntryLoader(plugin.id)
          if (!load) return null
          try {
            const page = plugin.desktopPage ?? null
            const module = page ? deferredPluginPage(plugin.id, load) : await load()
            // 整页入口只要求模块有 `Page`（可以是 default），卡片入口要求有 default
            const component = page ? (module?.Page ?? module?.default) : module?.default
            if (!component) return null
            const entry = {
              id: plugin.id,
              label: plugin.desktopEntry.label,
              // 位置是清单说了算的呈现选择：`header` 走顶栏，其余一律按侧栏一行画。
              // `position: 'top'` 是固定导航前的应用级入口，缺省放在 Settings 之后。
              placement: plugin.desktopEntry.placement === 'header' ? 'header' : 'sidebar',
              position: plugin.desktopEntry.position === 'top' ? 'top' : 'default',
              icon: plugin.icon,
              // 卡片宽度可以由插件模块声明（`export const card = { width }`）：插件、
              // 表格这类内容在 320px 里放不下，宿主只负责把数值夹到合理范围。
              cardWidth: clampCardWidth(module?.card?.width),
              module,
              page
            }
            loaded.set(plugin.id, entry)
            if (alive)
              setEntries(candidates.map((candidate) => loaded.get(candidate.id)).filter(Boolean))
            return entry
          } catch {
            return null
          }
        })
      )
      if (alive) setEntries(candidates.map((candidate) => loaded.get(candidate.id)).filter(Boolean))
    })()
    return () => {
      alive = false
    }
  }, [plugins])

  return entries
}

const CARD_MIN_WIDTH = 240
const CARD_MAX_WIDTH = 960

/**
 * 声明了静态页面目录的插件（通常是用户插件）：页面是运行时托管的那几个文件。
 *
 * 这类插件没有前端模块可加载，宿主用同源 iframe 打开同一份地址——应用里点开、
 * 浏览器里打开、手机上打开都是同一个页面。没有静态目录时返回 null，交回模块那条路。
 */
export function staticPageEntry(plugin) {
  const page = plugin?.desktopPage
  if (!plugin?.id || !page?.static) return null
  return {
    id: plugin.id,
    label: plugin.desktopEntry?.label || plugin.name || plugin.id,
    icon: plugin.icon,
    launcher: null,
    page,
    staticPage: true
  }
}

/**
 * 只声明了 `desktop.page`、没有 `desktop.entry` 的插件（例如标签：它没有侧栏一行，
 * 入口在 Plugins 页里那张卡上）也要能打开整页。
 *
 * 与 `usePluginEntries` 的区别是「按 id 现取」而不是「列出全部入口」：调用来自配置页
 * 里的一次点击，等回一个入口对象就够，不必把插件模块全加载一遍。取不到（停用、没有模块、
 * 没声明整页）返回 null——按钮那边据此如实说一句，而不是开了个空白页。
 */
export async function loadPluginPageEntry(pluginId) {
  if (!pluginId) return null
  const plugins = await readPluginsDetails()
  const plugin = plugins.find((item) => item?.id === pluginId)
  if (plugin?.state !== 'enabled' || !(plugin?.desktopPage || plugin?.desktopLauncher)) return null
  const staticEntry = staticPageEntry(plugin)
  if (staticEntry) return staticEntry
  const load = pluginEntryLoader(pluginId)
  if (!load) return null
  try {
    const module = await load()
    if (!(module?.Page ?? module?.default)) return null
    return {
      id: plugin.id,
      label: plugin.desktopEntry?.label || plugin.name,
      icon: plugin.icon,
      module,
      launcher: plugin.desktopLauncher ?? null,
      page: plugin.desktopPage ?? { title: plugin.desktopLauncher.title }
    }
  } catch {
    return null
  }
}

function clampCardWidth(width) {
  const value = Number(width)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.min(CARD_MAX_WIDTH, Math.max(CARD_MIN_WIDTH, Math.round(value)))
}
