// 探针「消息脚注」：每行消息底下那一排——复制、「已完成 · 15s」、日期时间。
//
// 盯三件事：
// 1. 不悬停也看得见（复制与时间都常驻，没有「鼠标进去才亮」）；
// 2. 一排里的图标与文字对齐在同一条中线上，`gap` 均匀；
// 3. 耗时与时间之间有一个 `·` 分开，助手行不再重复「完成」两个字。
// 脚注上只有一枚按钮（引用改为走选区浮条），所以 `#probe-out` 的 `buttons` 必须是 1。
//
// 行是正式的 `MessageRowView`（`ChatView.jsx`），外层给 `.main-chat .chat-view > .chat-transcript`
// 这三层（`main-chat.css` 的脚注规则挂在 `.main-chat` 下，正文缩进量
// `--chat-row-marker-width` 却声明在 `.chat-view` 上；少了 `chat-view`，助手行的缩进会
// 静默变成 0，脚注与正文左右边界的对齐就测不出来），样式不在这里抄。
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArcoProvider } from '@mica-config-ui/web'
import { MessageRowView } from '../../src/renderer/src/ChatView.jsx'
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

const SENT = Date.parse('2026-11-30T20:38:52+08:00')
const FIRST = Date.parse('2026-11-30T20:39:04+08:00')
const SECOND = Date.parse('2026-11-30T20:39:22+08:00')
const FINISHED = Date.parse('2026-11-30T20:39:37+08:00')

/** 一轮里模型说了两段话（中间调过工具），最后一段带整轮耗时；再给一轮提问 + 一条流式。
 *  中间那段的脚注按规则不画，所以这一屏能同时看到「有脚注」与「没有脚注」两种行。 */
const MESSAGES = [
  {
    id: 'u1',
    kind: 'message',
    role: 'user',
    text: '帮我把 vitest 的用例拆一下，按文件分组。',
    done: true,
    sentAt: SENT
  },
  {
    id: 'a1',
    kind: 'message',
    role: 'assistant',
    text: '先看一下现有用例的分布，再决定按什么维度拆。',
    done: true,
    finishedAt: FIRST,
    turnId: 't1'
  },
  {
    id: 'a2',
    kind: 'message',
    role: 'assistant',
    text: '拆成三份之后，单文件的用例从 180 条降到 60 条上下，跑一遍快了两倍。',
    done: true,
    finishedAt: SECOND,
    turnDurationMs: 45000,
    turnId: 't1'
  },
  {
    id: 'u2',
    kind: 'message',
    role: 'user',
    text: '地址是 http://localhost:5241/，vite 还在后台跑，你看完告我一声我关掉。',
    done: true,
    sentAt: FINISHED
  },
  {
    id: 'a3',
    kind: 'message',
    role: 'assistant',
    text: '这一条还在流式输出，所以不该有脚注。',
    done: false,
    turnId: 't2'
  }
]

function Probe() {
  const [theme, setTheme] = useState('dark')

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-appearance', appearanceOf(theme))
  }, [theme])

  // 给命令行复查用：每行脚注里到底渲染了什么、按钮和中线对不对齐
  useEffect(() => {
    const read = () => {
      const out = document.querySelector('#probe-out')
      if (!out) return
      const rows = [...document.querySelectorAll('.chat-transcript > .chat-message')]
      out.textContent = rows
        .map((row, index) => {
          const footer = row.querySelector('.chat-message-footer')
          const buttons = [...(footer?.querySelectorAll('.arco-btn') ?? [])]
          const meta = [...(footer?.querySelectorAll('.chat-message-elapsed, .chat-message-time') ?? [])]
          const centers = [...buttons, ...meta]
            .map((item) => Math.round(item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2))
          const aligned = centers.every((value) => Math.abs(value - centers[0]) <= 1)
          // 脚注内容与正文同一个左边界：多缩进一层（行缩进 + 脚注缩进叠着来）就是
          // 「复制图标和日期时间整体右移一截」，看起来像时间没对齐。
          const left = (node) => (node ? Math.round(node.getBoundingClientRect().left * 10) / 10 : null)
          const bodyLeft = left(row.querySelector('.chat-message-body'))
          // 量脚注的第一个子元素而不是脚注盒子本身：盒子左缘不含自己的 padding，
          // 而眼睛看到的是图标落在哪。
          const footLeft = left(footer?.firstElementChild)
          return [
            `row ${index} ${row.className.replace('chat-message ', '')}`,
            `  footer=${footer ? 'yes' : 'no'}  buttons=${buttons.length}  meta=${JSON.stringify(meta.map((m) => m.textContent))}`,
            `  centers=${JSON.stringify(centers)}  aligned=${aligned}`,
            `  bodyLeft=${bodyLeft}  footContentLeft=${footLeft}  flush=${bodyLeft === footLeft || bodyLeft == null || footLeft == null}`
          ].join('\n')
        })
        .join('\n')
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
        <span className="probe-toolbar-label">鼠标别碰消息，脚注也应该是亮的</span>
      </div>
      <div className="main-chat chat-view">
        <div className="chat-transcript">
          {MESSAGES.map((message) => (
            <MessageRowView
              key={message.id}
              message={message}
              latestReply={message.id === 'a2'}
            />
          ))}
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
