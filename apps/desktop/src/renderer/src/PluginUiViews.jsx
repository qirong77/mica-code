import { Suspense } from 'react'
import { lazyView } from './lazy-view'

/**
 * 插件界面能用的那几块**宿主自己的**视图。
 *
 * 为什么要有这一层：插件不该反向 import `ChatView`（那是渲染层的实现细节，改一次就
 * 把所有插件一起拖下水），但「等用户做一个选择」这件事只有对话区那一份卡片是对的
 * ——同一个 `ask` 形状、同一套选项/自由输入/倒计时/关闭。所以宿主把它挂到
 * `api.ui.AskDock` 上，插件只认这个键。
 *
 * 延迟加载：不用它的页面（绝大多数插件页与浮窗）不会为它把 ChatView 的 chunk 拉下来。
 * 它同时服务整页（`PluginPage`）与浮窗（`PluginLauncher`）：远程会话在浮窗里也能问人，
 * 否则那里就只是一个「发出去没人能回答」的输入框。
 */
const LazyAskDock = lazyView(() => import('./ChatView'), 'AskDock')

export function PluginAskDock(props) {
  return (
    <Suspense fallback={null}>
      <LazyAskDock {...props} />
    </Suspense>
  )
}

/**
 * 会话区「状态块」的宿主实现（`api.ui.SessionBlock`）。
 *
 * 和主对话区用的是同一个 `SessionBlock`（同样的左轨、同样的 `tone` 语义色）。
 * 插件页面里要画「一块状态」——进行中、完成、失败、提示——用它，不要自己描边配色：
 * 同一个意思在插件页和对话里要长得一样。它很轻（没有 ChatView 的依赖），直接同步导出。
 */
export { SessionBlock as PluginSessionBlock } from './SessionBlock'
