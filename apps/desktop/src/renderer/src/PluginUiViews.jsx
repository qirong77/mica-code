import { Suspense } from 'react'
import { lazyView } from './lazy-view'
import { SessionReceipt } from './SessionBlock'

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

// 插件页和浮窗只交给宿主文本与状态，不透传 class、style、组件或 DOM 属性。
// 这不是向主会话写入的通道；要保存回执用 ctx.ui.notice。
export function PluginSessionBlock({ tone, title, children, details }) {
  return <SessionReceipt tone={tone} title={title} text={children} details={details} />
}
