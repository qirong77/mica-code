import { useEffect, useMemo, useState } from 'react'
import { Button } from '@mica-config-ui/web'
import { createPluginHostApi } from './plugin-host'
import { pluginEntryLoader } from './plugin-entries'
import { readPluginsDetails } from './plugins-details'
import { PluginAskDock, PluginSessionBlock } from './PluginUiViews'
import { PluginSurface } from './PluginSurface'

/**
 * Small standalone renderer for a manifest-declared launcher; never mounts a chat.
 *
 * `api.ui.AskDock` 与整页共用同一份：浮窗里也可能是一条真的远程会话，而「这一轮在等
 * 用户做一个选择」不能因为在浮窗里就没人能答——那样的输入框等于把话发进一个死胡同。
 * 插件可根据 `api.ui.AskDock` 判断是否能处理交互提问。
 */
export function PluginLauncher({ pluginId }) {
  const api = useMemo(
    () => ({
      ...createPluginHostApi(pluginId),
      ui: { AskDock: PluginAskDock, SessionBlock: PluginSessionBlock }
    }),
    [pluginId]
  )
  const [state, setState] = useState({ Component: null, error: '' })
  useEffect(() => {
    let alive = true
    Promise.resolve()
      .then(async () => {
        const plugin = (await readPluginsDetails({ force: true })).find(
          (item) => item.id === pluginId
        )
        if (plugin?.state !== 'enabled' || !plugin.desktopLauncher)
          throw new Error('插件已停用或没有桌面启动器')
        const load = pluginEntryLoader(pluginId)
        const module = load ? await load() : null
        if (!module?.Launcher) throw new Error('插件没有提供启动器界面')
        if (alive) setState({ Component: module.Launcher, error: '' })
      })
      .catch((error) => {
        if (alive) setState({ Component: null, error: error.message })
      })
    return () => {
      alive = false
    }
  }, [pluginId])
  return (
    <div className="mica-config-ui h-full bg-canvas text-fg">
      {state.Component ? (
        <PluginSurface api={api} surface="launcher" className="h-full">
          <state.Component api={api} />
        </PluginSurface>
      ) : (
        <div
          className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm"
          role="status"
        >
          {state.error || '正在打开…'}
          {state.error && (
            <Button size="compact" onClick={() => window.location.reload()}>
              重试
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
