/**
 * 插件页把窗口地址「钉」在自己身上的那一层。
 *
 * 背景：应用里点开插件整页时窗口地址仍是 `/`（`pluginPage` 只是 `App.jsx` 的一个
 * `useState`），刷新一下就把人送回本地对话。对一条**远程会话**来说这等于人还在另一台
 * 机器上干活、窗口自己走开了。所以插件可以显式说「这一块值得刷新后还在这里」
 * （`api.page.pin()`），宿主把当前窗口地址换成那个页面的真地址——`replaceState`，
 * 不重载、不留历史——刷新时由运行时按路径挂独立页（`PluginPageWindow`）。
 *
 * 收起这一层（`close` / 返回 / 打开文件 / 进设置）要还原的**是进入前的那个地址**，
 * 不是写死的 `/`：进来时可能停在 `/?editor=…` 或 `/?session=…`，把人丢回根地址等于
 * 顺手改了另一个状态。只有插件要求时才钉；别的插件页仍是「地址只在顶栏显示」的老行为。
 * 失败（沙箱里拒绝 `replaceState`）一律回 false，页面照常用，只是刷新不留在这里。
 */
export function createPageAddressPinner(
  location = () => globalThis.window?.location,
  history = () => globalThis.window?.history,
) {
  let pinned = ''
  // 进入前的那一份地址（`pathname + search + hash`）：第一次钉住时记下，还原时用
  let restore = ''

  const replace = (url) => {
    const target = history()
    if (!target || typeof target.replaceState !== 'function') return false
    try {
      target.replaceState(null, '', url)
      return true
    } catch {
      return false
    }
  }

  const currentAddress = () => {
    const location_ = location()
    if (!location_) return ''
    const path = typeof location_.pathname === 'string' ? location_.pathname : ''
    const search = typeof location_.search === 'string' ? location_.search : ''
    const hash = typeof location_.hash === 'string' ? location_.hash : ''
    return path ? `${path}${search}${hash}` : ''
  }

  return {
    /** 把窗口地址定在 `url` 上。返回是否成功。 */
    pin(url) {
      if (typeof url !== 'string' || !url) return false
      // 只记第一次：之后页面在自己的地址里换内容（比如换了会话），进来的入口不变
      if (!pinned) restore = currentAddress()
      if (!replace(url)) return false
      pinned = url
      return true
    },
    /** 还原成进入前的地址。没钉过就什么都不做（返回 false）。 */
    release() {
      if (!pinned) return false
      const back = restore || '/'
      pinned = ''
      restore = ''
      return replace(back)
    },
    /** 现在钉着的地址（没钉是空串）——测试与调试用。 */
    current() {
      return pinned
    },
  }
}
