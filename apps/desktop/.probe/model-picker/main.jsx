// 探针「模型选择器」：输入框底栏右侧那枚「服务商 / 模型」级联（推理强度是它旁边另一枚选择器）。
//
// 盯一件事：级联弹层从右列长出来以后，还在不在窗口里。
// 左列服务商、右列模型，两列一起比这枚触发器宽得多；弹层又是按「右缘贴触发器右缘」
// 展开的，所以它必须能往左让——让不出去就会顶出窗口右边、被裁掉，而左边全是空位。
//
// 组件是正式的 `ComposerModelPicker`（`ComposerPickers.jsx`），外面套的是真
// `ChatView` 的类名链（`.chat-composer > .chat-composer-actions > .composer-execute-tools`），
// 样式全部来自 `main-chat.css` / `app.css`。
//
// 弹层还挂在触发器上（`getPopupContainer` 取 `node.parentElement`）时，三条列宽量出来
// `出窗口右缘` 是 2.8 / 2.8 / 78px：左缘被 Arco 夹在 260px 的触发器里，两列菜单只能往右长。
// 改挂到 `.chat-composer` 之后三条都是负数（-81.8 / -81.8 / -20），右缘贴回触发器右缘。
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArcoProvider } from '@mica-config-ui/web'
import { ComposerEffortPicker, ComposerModelPicker } from '../../src/renderer/src/ComposerPickers.jsx'
import { ChatContextUsage } from '../../src/renderer/src/ChatContextUsage.jsx'
import { modelCascaderOptions } from '../../src/renderer/src/chat-model-identity.js'
import '../../src/renderer/assets/app.css'
import '../../src/renderer/assets/main-chat.css'
import './probe.css'

const THEMES = [
  { id: 'dark', label: 'Darcula' },
  { id: 'light', label: 'Light' }
]

function appearanceOf(theme) {
  return theme.includes('light') ? 'light' : 'dark'
}

/**
 * 和本机目录同形状：三四个服务商、每个几档模型，触发器的文案也按真实长度给。
 * `?catalog=big` 一个服务商十几档（列表要出滚动条）、`?catalog=short` 只有一家一档，
 * 用来核对「悬停换服务商时弹层不伸缩」在两种极端目录下都成立。
 */
const CATALOGS = {
  default: [
    // 本机的真实形状：一家只有一档、一家六档、一家两档——列高差最多的时候。
    { id: 'deepseek/deepseek-flash' },
    { id: 'krill/gpt-5.6-luna' },
    { id: 'krill/gpt-6.1-sol' },
    { id: 'krill/gpt-6.1-terra' },
    { id: 'krill/gpt-6.1-sol-fast' },
    { id: 'krill/gpt-6.2-astra-fast' },
    { id: 'krill/gpt-6.2-astra' },
    { id: 'us-codexgo/gpt-6.2-sol' },
    { id: 'us-codexgo/gpt-6.2-astra' }
  ],
  big: [
    ...Array.from({ length: 14 }, (_, index) => ({ id: `deepseek/gpt-6.${index}-astra` })),
    { id: 'krill/gpt-6.2-sol' },
    { id: 'us-codexgo/gpt-6.2-sol' }
  ],
  short: [{ id: 'deepseek/deepseek-flash' }]
}

const variant = new URLSearchParams(window.location.search).get('catalog') || 'default'

const CATALOG = {
  loading: false,
  options: modelCascaderOptions(CATALOGS[variant] || CATALOGS.default)
}

const VALUE = variant === 'short' ? 'deepseek/deepseek-flash' : 'krill/gpt-6.2-astra-fast'

function Case({ width, label, value }) {
  const [open, setOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  return (
    <section className="probe-case" data-width={width}>
      <div className="probe-case-label">{label}</div>
      <div className="probe-column" style={{ width }}>
        <div className="main-chat chat-conversation-layout">
          <div className="chat-composer-dock">
            <div className="chat-composer">
              <div className="chat-composer-input">
                <textarea rows={2} defaultValue="" aria-label="对话输入" />
              </div>
              <div className="chat-composer-actions">
                <div className="composer-input-tools">
                  <span className="probe-composer-fake-button">+</span>
                </div>
                <div className="composer-execute-tools">
                  <ComposerModelPicker
                    value={value}
                    open={open}
                    catalog={CATALOG}
                    disabled={false}
                    onVisibleChange={(visible) => setOpen(visible)}
                    onSelect={() => {}}
                    onEscape={() => setOpen(false)}
                  />
                  <ComposerEffortPicker
                    efforts={['low', 'medium', 'high', 'xhigh']}
                    value="high"
                    open={effortOpen}
                    disabled={false}
                    onVisibleChange={setEffortOpen}
                    onSelect={() => setEffortOpen(false)}
                    onEscape={() => setEffortOpen(false)}
                  />
                  {/* 真实圆环：探针没有会话 id，悬停卡片给不出快照，但形态与输入条上一致。 */}
                  <ChatContextUsage
                    sessionId=""
                    usedTokens={115200}
                    windowSize={1048576}
                    cachedPct={99}
                  />
                  <span className="probe-composer-fake-button">send</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

const round = (value) => Math.round(value * 10) / 10

/**
 * 每个案例报三件事：弹层自己的左右缘、它相对窗口越界多少、它相对输入条落在哪。
 * 「出窗口」为正数就是被裁掉的部分。
 * 顺带报弹层的 top / 高度与两列的高度：悬停换服务商时这四个数都不该变——弹层贴着输入条
 * 向上长，高度一变指针底下那几行就跳，跳完指针落到面板外面，面板自己就关了。
 */
export function measure() {
  const rows = [...document.querySelectorAll('.probe-case')].map((section) => {
    const popup = section.querySelector('.composer-model-menu')
    const composer = section.querySelector('.chat-composer')
    const picker = section.querySelector('.composer-model-picker')
    const box = (node) => (node ? node.getBoundingClientRect() : null)
    const p = box(popup)
    const c = box(composer)
    const k = box(picker)
    if (!p) return `${section.dataset.width}px  弹层未打开`
    const columns = [...section.querySelectorAll('.arco-cascader-list-column')].map((node) => round(node.getBoundingClientRect().height))
    return [
      `${section.dataset.width}px`,
      `  弹层  left=${round(p.left)} right=${round(p.right)} w=${round(p.width)}`,
      `  弹层纵向 top=${round(p.top)} h=${round(p.height)}  列高=${JSON.stringify(columns)}`,
      `  输入条 left=${round(c.left)} right=${round(c.right)}`,
      `  触发器 left=${round(k.left)} right=${round(k.right)} w=${round(k.width)}`,
      `  出窗口右缘 ${round(p.right - window.innerWidth)}px  出窗口左缘 ${round(-p.left)}px`,
      `  弹层比输入条左出 ${round(c.left - p.left)}px（负数是还在输入条里面）`
    ].join('\n')
  })
  return [`窗口  w=${window.innerWidth}`, ...rows].join('\n')
}

window.__probe = { measure }

function Probe() {
  const [theme, setTheme] = useState('dark')

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-appearance', appearanceOf(theme))
  }, [theme])

  useEffect(() => {
    const out = document.querySelector('#probe-out')
    let frames = 0
    let raf = 0
    const tick = () => {
      frames += 1
      if (out) out.textContent = measure()
      // 弹层要等两列都渲染完（右列是展开后才有的）才量得准，前几帧持续刷新。
      if (frames < 40) raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(raf)
  }, [theme])

  return (
    <>
      <div className="probe-toolbar">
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
      </div>
      <div className="probe-stage">
        <Case width={760} label="760px 对话列（桌面）" value={VALUE} />
        <Case width={520} label="520px 对话列（窄面板）" value={VALUE} />
        <Case width={340} label="340px 对话列（手机）" value={VALUE} />
      </div>
    </>
  )
}

createRoot(document.getElementById('root')).render(
  <ArcoProvider>
    <Probe />
  </ArcoProvider>
)
