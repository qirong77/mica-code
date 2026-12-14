// 文件预览分类（纯逻辑）：决定编辑器和对话里的文件链接怎样展示一份文件。
//
// 图片与 SVG 不走文本编辑链路：`files:read` 会拒绝二进制文件，SVG 虽然能当文本读，
// 但用户点开它通常是想看渲染结果。扩展名清单与 `chat-paths.js` 的图片识别保持一致。

const RASTER_IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'avif',
  'ico',
  'heic',
  'tiff'
])

function extensionOf(path) {
  const clean = String(path || '').split(/[?#]/)[0]
  const name = clean.split(/[\\/]/).pop() || ''
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

/** `'image'`（位图）/ `'svg'`（可渲染也可看源码）/ `'text'`（普通文本）。 */
export function filePreviewKind(path) {
  const extension = extensionOf(path)
  if (extension === 'svg') return 'svg'
  if (RASTER_IMAGE_EXTENSIONS.has(extension)) return 'image'
  return 'text'
}

/** 页签这一刻显示的是图片/SVG 预览，而不是 Monaco 文本编辑器。 */
export function showsFilePreview(tab) {
  if (!tab) return false
  if (tab.previewKind === 'image') return true
  return tab.previewKind === 'svg' && tab.previewMode === true
}
