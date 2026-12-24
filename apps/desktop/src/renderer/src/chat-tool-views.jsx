import { IconAlertCircle, IconCheck, IconLoader2 } from '@tabler/icons-react'
import { PathText } from './PathToken'
import { toolIcon, useToolIcons } from './tool-icons'
import { formatLogElapsed, toolCallText, toolDurationMs } from './chat-tool-display'

/**
 * 「一个 mica 运行实例正在做什么」的那几行——思考、工具调用。
 *
 * 单独成文件是因为它有两个消费者：主对话的回合日志（ChatView 的思考块与停靠区）与插件面板
 * （任何运行实例跑工具的样子都该和主对话一模一样）。调用方不能 import
 * `ChatView.jsx`（那是循环依赖），所以这些展示件必须抽出来，而不是各写一份。
 *
 * 两条硬约束：
 * - **工具行只占一行**：超长就裁成省略号，不再往下铺工具输出——多行日志把对话区挤没了。
 *   终端那边（`mica-ui/agentTurnLogItems.tsx`）同一套规则。
 * - 思考照旧整段折行（它不是日志行，是这一轮想了什么）；工具行想看详情就点开，
 *   完整入参/输出在 `chat-tool-detail.jsx` 的弹窗里，`onOpen` 由调用方决定弹哪个
 *   （每个消费者各持一份状态，避免互相干扰）。
 *
 * 只用 `.chat-turn-log-*` 那套类，容器（`.chat-turn-log`）由调用方给。
 */

/** 工具行文案：多行命令先收成一行，超长部分交给 CSS 的 text-overflow。 */
function singleLine(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function toolStatusClass(tool) {
  if (tool?.status === 'error') return 'chat-turn-log-error'
  if (tool?.status === 'unknown') return 'chat-turn-log-unknown'
  if (['pending', 'running'].includes(tool?.status)) return 'chat-turn-log-running'
  return 'chat-turn-log-complete'
}

/**
 * 删掉思考正文里的空行（含只有空白的行）。
 *
 * OpenAI 一类模型常在每段之间连打两三个换行，而每段本身就只有一行：面板被撑成
 * 一屏大半是空白，真正想的几句被挤到上下两端、互相看不见。思考是纯文本、一行一段，
 * 空行不承载信息——删掉后行数就等于有内容的行数，段落仍靠换行分开。
 *
 * 流式追加时同样的合并规则，所以中途不会先撑高再收回去。
 */
export function collapseThinkingBlankLines(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')
}

/**
 * 思考过程的一整段（`.chat-turn-log-thinking` 自己负责边框与折行）。
 *
 * 思考正文也是纯文本，里面的路径与链接同样可点：用户读到这里想打开文件/网址时，
 * 不该先把它复制出去。
 */
export function ReasoningRow({ text }) {
  const body = collapseThinkingBlankLines(text)
  if (!body) return null
  return (
    <div className="chat-turn-log-thinking">
      <PathText text={body} />
    </div>
  )
}

/**
 * 一行工具调用：状态色 + 图标 + 文案 + 耗时。点开看参数与输出。
 *
 * `now` 只给还在跑的那一行算耗时（已完成的行用 `finishedAt`，与 ChatView 的 memo 判定一致）。
 */
export function ToolActivityRow({ tool, now = Date.now(), onOpen }) {
  // 工具 emoji 来自宿主投影（插件工具也在里面）：订阅它，投影到了这一行自己会重画。
  const icons = useToolIcons()
  if (!tool) return null
  const running = ['pending', 'running'].includes(tool.status)
  // 没有起止时间的调用（如 subagent 时间线里配不上调用的孤立结果）不显示耗时，
  // 免得每一行都挂一个没有意义的 `0ms`。
  const elapsed = tool.durationKnown === false ? 0 : toolDurationMs(tool, now)
  const duration = elapsed > 0 ? formatLogElapsed(elapsed) : ''
  const text = singleLine(toolCallText(tool))

  return (
    <div className={`chat-turn-log-tool ${toolStatusClass(tool)}`}>
      <button
        type="button"
        className="chat-turn-log-row"
        title={`${text}\n\n点击查看调用详情`}
        onClick={() => onOpen?.()}
      >
        <span className="chat-turn-log-icon" aria-hidden="true">
          {toolIcon(tool.tool, icons)}
        </span>
        <span className="chat-turn-log-display">{text}</span>
        {/* 状态变化留在行尾，结束时不移走行首的图标与工具名。 */}
        <span className="chat-turn-log-status">
          {running ? (
            <IconLoader2 size={12} className="animate-spin" aria-label="执行中" />
          ) : tool.status === 'error' ? (
            <IconAlertCircle size={13} aria-label="执行失败" />
          ) : tool.status === 'completed' ? (
            <IconCheck size={13} aria-label="已完成" />
          ) : null}
        </span>
        {duration ? (
          <span className="chat-turn-log-duration">{running ? duration : `(${duration})`}</span>
        ) : null}
      </button>
    </div>
  )
}
