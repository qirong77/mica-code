/**
 * 从访达把文件拖进输入框 → 落到草稿文本里的绝对路径。
 *
 * 页面拿不到真实路径：`File.path` 从 Electron 32 起已删除，`webUtils.getPathForFile`
 * 只有外壳的隔离桥能调（见 `preload/index.js` 的 `micaClient.filePath`）。桥不可用时
 * （纯浏览器宿主）退到 `dataTransfer` 里的 `text/uri-list`——有些平台拖文件过来会带
 * 一份 `file://` URL，按文件名对得上就用；对不上就留空，调用方据此提示，
 * 绝不猜一个来路不明的路径（与粘贴同一条规则，见 composer-paste.js）。
 */

function baseName(path) {
  const parts = String(path ?? '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

/** `text/uri-list` → 本地路径（只认 file 协议，非法 URL 直接跳过）。 */
export function fileUrlsFromUriList(text) {
  const paths = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const value = line.trim()
    if (!value || value.startsWith('#') || !/^file:\/\//i.test(value)) continue
    try {
      const decoded = decodeURIComponent(new URL(value).pathname)
      if (decoded) paths.push(decoded)
    } catch {
      // 非法 URL 忽略：这条路本来就是降级路径
    }
  }
  return paths
}

/**
 * 拖进来的文件 → 与 `files` 同序的路径数组，拿不到的位置是空串。
 * `resolve` 就是 `window.micaClient?.filePath`（外壳里的隔离桥，可能不存在）。
 */
export function droppedFilePaths({ files, uriList, resolve } = {}) {
  const list = Array.from(files ?? [])
  const pool = fileUrlsFromUriList(uriList)
  return list.map((file) => {
    if (typeof resolve === 'function') {
      try {
        const path = resolve(file)
        if (typeof path === 'string' && path) return path
      } catch {
        // 桥报错等同于拿不到，继续走降级
      }
    }
    const name = String(file?.name ?? '').toLowerCase()
    if (!name) return ''
    const index = pool.findIndex((path) => baseName(path).toLowerCase() === name)
    return index >= 0 ? pool.splice(index, 1)[0] : ''
  })
}

/** 路径 → 输入框里的文本：图片仍是 `[Image](路径)`（模型按图片读），其余就是路径本身。 */
export function composerDropText(files, paths) {
  const parts = []
  Array.from(files ?? []).forEach((file, index) => {
    const path = paths?.[index]
    if (!path) return
    parts.push(String(file?.type ?? '').startsWith('image/') ? `[Image](${path})` : path)
  })
  return parts.join(' ')
}
