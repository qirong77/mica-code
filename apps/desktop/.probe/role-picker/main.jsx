// 探针「角色选择器」：输入框底栏那枚「默认角色」下拉。
//
// 盯两件事：
// 1. 每行能认出是哪个角色——选项的 `label` 是标题，`detail` 只是右侧副标题；
// 2. 弹层只有列表那么高，不出现空白块、不留被裁掉的半行。
//
// 组件是正式的 `ComposerRolePicker`（`ComposerPickers.jsx`），弹层容器与真输入条一致
// （`getPopupContainer` 取 `.composer-picker` 的父元素），样式全部来自 `main-chat.css`。
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArcoProvider } from '@mica-config-ui/web'
import { ComposerRolePicker } from '../../src/renderer/src/ComposerPickers.jsx'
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

/**
 * 宿主下发的 `roles` 长这样：插件带来的角色带 `tag: 'plugin'`，用户自己写的只有名字。
 * 这里按 `window.mica.chat.roles()` 的返回形状摆一份，再交给 `ChatView` 里同一个拼装逻辑。
 */
const ROLES = [
  { name: 'notebook', tag: 'plugin', pluginId: 'notebook' },
  { name: 'user.demand-dev', tag: 'plugin', pluginId: 'user.demand-dev' },
  { name: '需求开发' },
  { name: '代码审查' },
  { name: 'grill' }
]

/** `ChatView.jsx` 的 `openPicker('role')` 怎么拼 options：`value` 是契约，`label` 是标题，
 *  `detail` 只当行尾的灰色副标题（来源），不重复角色名。 */
function roleOptions(roles) {
  return [
    { value: 'default', label: '默认角色', detail: '内置默认系统提示' },
    ...roles.map((role) => {
      const pluginId = typeof role.pluginId === 'string' ? role.pluginId.trim() : ''
      return {
        value: role.name,
        label: role.name,
        ...(role.tag === 'plugin'
          ? { detail: pluginId && pluginId !== role.name ? `插件 · ${pluginId}` : '插件' }
          : {})
      }
    })
  ]
}

function Case({ label, hint, options }) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('default')
  return (
    <section className="probe-case">
      <div className="probe-case-label">
        {label}
        {hint ? <span className="probe-case-hint">{hint}</span> : null}
      </div>
      <div className="probe-dock">
        <div className="probe-composer">
          <div className="composer-input-tools">
            <ComposerRolePicker
              value={value}
              open={open}
              catalog={{ loading: false, error: '', options }}
              disabled={false}
              onVisibleChange={(visible) => setOpen(visible)}
              onSelect={(next) => {
                setValue(next)
                setOpen(false)
              }}
              onEscape={() => setOpen(false)}
            />
          </div>
          <div className="probe-composer-input">描述这个任务，或按 / 选命令…</div>
        </div>
      </div>
    </section>
  )
}

function Probe() {
  const [theme, setTheme] = useState('dark')

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    document.documentElement.setAttribute('data-appearance', appearanceOf(theme))
  }, [theme])

  // 给命令行复查用：弹层结构、每行文本、高度
  useEffect(() => {
    const timer = window.setInterval(() => {
      const popup = document.querySelector('.composer-role-menu')
      const out = document.querySelector('#probe-out')
      if (!out) return
      if (!popup) {
        out.textContent = '弹层未打开'
        return
      }
      const rows = [...popup.querySelectorAll('.arco-select-option')]
      out.textContent = [
        `popup  h=${Math.round(popup.getBoundingClientRect().height)}`,
        `inner  h=${Math.round(popup.querySelector('.arco-select-popup-inner')?.getBoundingClientRect().height ?? 0)}`,
        ...rows.map((row, i) => {
          const box = row.getBoundingClientRect()
          return `row ${i}  h=${Math.round(box.height)}  text=${JSON.stringify(row.textContent)}`
        })
      ].join('\n')
    }, 400)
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
      </div>
      <div className="probe-stage">
        <Case
          label="六七个角色（插件带来的 + 自己写的）"
          hint="每行都是「名字 + 来源」，行高一致，弹层只有列表那么高"
          options={roleOptions(ROLES)}
        />
        <Case
          label="长名单（滚动与最大高度）"
          hint="超过 max-height 就在弹层里滚，最后一行不会被裁一半"
          options={roleOptions(
            Array.from({ length: 18 }, (_, i) => ({ name: `role-${String(i + 1).padStart(2, '0')}` }))
          )}
        />
      </div>
    </>
  )
}

createRoot(document.getElementById('root')).render(
  <ArcoProvider>
    <Probe />
  </ArcoProvider>
)
