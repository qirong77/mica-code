/**
 * 会话区「次级块」的统一外框。
 *
 * 主对话区里除了用户气泡和助手正文之外，还有一堆块：通知、命令回执、重试结果、
 * 长回复摘要、压缩检查点……它们原来各写各的 class 与配色，看起来像不同作者画的。
 * 这一层把共同的部分收拢成一套：
 *
 * - **一条左轨**（`chat-block` + `data-tone`，颜色见 `main-chat.css`），和思考块、
 *   底部停靠区的计划轨是同一条语言；
 * - **一个色调集合** `info | running | success | warning | error`，颜色只表达语义，
 *   块与块之间不再各挑一种高亮方式；
 * - **图标 + 正文** 两个固定槽位，正文宽度与行高沿用对话流的阅读栏。
 *
 * 插件也通过 `api.ui.SessionBlock` 拿到同一个组件（见 `PluginUiViews.jsx`）：
 * 插件页面里要画「一块状态」，用它，不要再自己描边配色。
 */
export const SESSION_BLOCK_TONES = ['info', 'running', 'success', 'warning', 'error']

export function SessionBlock({
  tone = 'info',
  icon: Icon,
  className = '',
  children,
  ...rest
}) {
  const resolved = SESSION_BLOCK_TONES.includes(tone) ? tone : 'info'
  return (
    <div
      className={`chat-notice chat-block${className ? ` ${className}` : ''}`}
      data-tone={resolved}
      {...rest}
    >
      {Icon ? <Icon className="chat-notice-icon" size={16} aria-hidden="true" /> : null}
      <div className="chat-notice-body">{children}</div>
    </div>
  )
}
