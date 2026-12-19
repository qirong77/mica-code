/**
 * 顶部通知宿主：把 `notify()` 推进来的每条通知同步到 Arco `Message`。
 *
 * 提示的外观（圆形状态图标、顶部居中堆叠、进出场动画）全部交给组件库的全局提示，
 * 与配置页、弹窗里的控件同源；这里只负责把通知队列的语义映射过去：
 * - 同 id（同 key）原地更新内容；
 * - 计时到点、被队列淘汰或用户点了动作时调用 Arco 返回的关闭函数；
 * - `actions` 放在正文右侧，仍套 `.mica-config-ui.is-embed` 才拿得到共享 Button 的样式。
 */
import { useEffect, useRef } from 'react'
import Message from '@arco-design/web-react/es/Message'
import { Button } from '@mica-config-ui/web'
import { dismissNotification, getNotifications, subscribeNotifications } from './notify'

const LEVEL_TYPES = {
  info: 'info',
  success: 'success',
  warning: 'warning',
  // 旧调用里写成 `warn` 的也按警告提示处理，不再静默落回 info。
  warn: 'warning',
  error: 'error'
}

function NoticeMessage({ item }) {
  const actions = item.actions || []
  return (
    <span className="notice-message">
      <span className="notice-message-body">
        {item.text ? <span className="notice-message-text">{item.text}</span> : null}
        {item.detail ? <span className="notice-message-detail">{item.detail}</span> : null}
      </span>
      {actions.length > 0 ? (
        <span className="mica-config-ui is-embed notice-message-actions">
          {actions.map((action) => (
            <Button
              key={action.label}
              size="compact"
              variant={action.variant || 'ghost'}
              disabled={action.disabled}
              onClick={() => {
                // 点了就收掉：这类通知几乎都是「点一下表示知道了」。
                dismissNotification(item.id)
                action.onClick?.()
              }}
            >
              {action.label}
            </Button>
          ))}
        </span>
      ) : null}
    </span>
  )
}

export function NotificationHost() {
  // React 19 下 Arco 的静态 `Message.info()` 会回落到已经移除的 `ReactDOM.render`，
  // 因此用组件库的 `useMessage`：提示挂在本树的 holder 里，随应用一起渲染。
  const [message, contextHolder] = Message.useMessage()
  // `useMessage` 每次渲染都返回新闭包，提示实例只认第一次渲染那份；这里把它固定住，
  // 同步 effect 才能一直操作同一组实例。
  const messageRef = useRef(null)
  if (!messageRef.current) messageRef.current = message

  useEffect(() => {
    const shown = new Map()
    const timers = new Map()

    const clearTimer = (id) => {
      const entry = timers.get(id)
      if (!entry) return
      window.clearTimeout(entry.timer)
      timers.delete(id)
    }

    const show = (item) => {
      const type = LEVEL_TYPES[item.level] || 'info'
      const close = messageRef.current[type]({
        id: item.id,
        content: <NoticeMessage item={item} />,
        // 自动消失由下面的定时器调 `dismissNotification` 触发；Arco 自己的计时器
        // 不会回调队列清理，两边各算一份会让队列里留下已经看不到的旧通知。
        duration: 0,
        closable: false
      })
      shown.set(item.id, { close, item })
      // 与旧卡片一致的计时口径：同一 id 只在 `timeout` / `createdAt` 变化时重新计时
      // （同 key 更新时 `notify()` 会保留 createdAt）。
      const timerKey = `${item.timeout}:${item.createdAt}`
      const current = timers.get(item.id)
      if (item.timeout > 0 && (!current || current.key !== timerKey)) {
        clearTimer(item.id)
        timers.set(item.id, {
          key: timerKey,
          timer: window.setTimeout(() => dismissNotification(item.id), item.timeout)
        })
      } else if (!item.timeout) {
        clearTimer(item.id)
      }
    }

    const sync = (items) => {
      const present = new Set(items.map((item) => item.id))
      for (const [id, entry] of shown) {
        if (present.has(id)) continue
        entry.close?.()
        shown.delete(id)
        clearTimer(id)
      }
      for (const item of items) {
        // `notify()` 只在新增或同 key 更新时换对象，其余条目的引用保持不变：
        // 用引用判断是否需要同步到 Arco，避免每次队列变化都把已显示的提示整批重建。
        if (shown.get(item.id)?.item === item) continue
        show(item)
      }
    }

    const unsubscribe = subscribeNotifications(sync)
    sync(getNotifications())
    return () => {
      unsubscribe()
      for (const entry of timers.values()) window.clearTimeout(entry.timer)
      for (const entry of shown.values()) entry.close?.()
      shown.clear()
      timers.clear()
    }
  }, [])

  return contextHolder
}
