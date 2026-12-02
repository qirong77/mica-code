// 探针「提问列表」：对话左缘那列短横线导轨（照 Codex 的轮次轨），点开之后是一列本次对话的提问。
//
// 盯两件事：
// 1. 每行最右一列是提问时刻（今天的只给 `20:38`，更早的补上 `11-29 09:05`），
//    整列右对齐，扫下来是一条竖着的时刻栏；
// 2. `当前` 让到时刻左边，不挤占那一列。
//
// 组件是正式的 `ChatPromptTimeline`（`ChatPromptTimeline.jsx`），左侧那列「对话」是
// 假的可滚动列表——它只需要一个能滚、每行带 `data-chat-user-message` + `data-message-id`
// 的容器，导轨靠量它的位置判断哪条是「当前」。
import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArcoProvider } from '@mica-config-ui/web'
import { ChatPromptTimeline } from '../../src/renderer/src/ChatPromptTimeline.jsx'
import '../../src/renderer/assets/app.css'
import '../../src/renderer/assets/main-chat.css'
import './probe.css'

const THEMES = [
  { id: 'dark', label: 'Darcula' },
  { id: 'light', label: 'Light' },
  { id: 'mocha', label: 'Mocha' },
  { id: 'latte', label: 'Latte' },
  { id: 'tokyo-night', label: 'Tokyo' }
]

function appearanceOf(theme) {
  return theme.includes('light') || theme === 'latte' ? 'light' : 'dark'
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** 现在往回推几小时 / 几天，覆盖「今天只给时分」与「更早补月日」两种写法。 */
function at(offsetMs) {
  return Date.now() - offsetMs
}

const PROMPTS = [
  { id: 'p1', text: '为什么我填写了服务器和配置，但是插件提示没填写？', sentAt: at(6 * DAY + 3 * HOUR) },
  { id: 'p2', text: '选择角色的 UI 有问题', sentAt: at(5 * DAY + 2 * HOUR) },
  { id: 'p3', text: '引用文件 和 快速压缩（强力）这两个按钮不要常驻在输入栏的上方', sentAt: at(3 * DAY) },
  { id: 'p4', text: '现在模型多次返回的间隔太大了，考虑缩小间隔，然后在每次返回的前面都加一个圆点', sentAt: at(2 * DAY + 5 * HOUR) },
  { id: 'p5', text: '这 UI 还是有问题啊，而且好像没用到组件库', sentAt: at(DAY + 4 * HOUR) },
  { id: 'p6', text: '你开个页面我看看效果', sentAt: at(DAY + 20 * MINUTE) },
  { id: 'p7', text: '优化底部的这部分的 UI，让其常驻展示，且做对齐', sentAt: at(95 * MINUTE) },
  { id: 'p8', text: '删除复制按钮旁边的引用图标', sentAt: at(38 * MINUTE) },
  { id: 'p9', text: '这个多选列表，要显示时间', sentAt: at(2 * MINUTE) }
]

function Probe() {
  const [theme, setTheme] = useState('dark')
  const listRef = useRef(null)
  const prompts = useMemo(() => PROMPTS, [])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-appearance', appearanceOf(theme))
  }, [theme])

  // 面板默认是收起的：点一下左侧那根导轨（小圆点）打开。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      document.querySelector('.chat-prompt-handle')?.click()
    }, 300)
    return () => window.clearTimeout(timer)
  }, [])

  // 给命令行复查用：每行渲染出来的文本、以及时刻是否右对齐在同一列
  useEffect(() => {
    const read = () => {
      const out = document.querySelector('#probe-out')
      if (!out) return
      const rows = [...document.querySelectorAll('.chat-prompt-row')]
      if (!rows.length) {
        out.textContent = '面板没打开（点左侧圆点）'
        return
      }
      const right = rows.map((row) => {
        const time = row.querySelector('.chat-prompt-time')
        return time ? Math.round(time.getBoundingClientRect().right) : null
      })
      out.textContent = [
        ...rows.map((row, index) => `row ${index}  ${JSON.stringify(row.textContent)}`),
        `时刻右缘=${JSON.stringify(right)}`
      ].join('\n')
    }
    read()
    const timer = window.setInterval(read, 600)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <>
      <div className="probe-toolbar">
        <span className="probe-toolbar-label">主题</span>
        {THEMES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`probe-theme${theme === item.id ? ' is-active' : ''}`}
            onClick={() => setTheme(item.id)}
          >
            {item.label}
          </button>
        ))}
        <span className="probe-toolbar-label">面板会在打开后自动弹出；左侧圆点可重新开合</span>
      </div>
      <div className="probe-stage">
        <div className="chat-pane probe-pane">
          <div className="probe-list" ref={listRef}>
            {PROMPTS.map((prompt) => (
              <div key={prompt.id} data-chat-user-message data-message-id={prompt.id} className="probe-message">
                <span className="probe-message-role">你</span>
                <p>{prompt.text}</p>
              </div>
            ))}
          </div>
          <ChatPromptTimeline
            prompts={prompts}
            listRef={listRef}
            onJump={() => {}}
            hasOlder={false}
            loadingOlder={false}
            historyError=""
            onLoadOlder={() => {}}
          />
        </div>
      </div>
    </>
  )
}

createRoot(document.getElementById('root')).render(
  <ArcoProvider>
    <Probe />
  </ArcoProvider>
)
