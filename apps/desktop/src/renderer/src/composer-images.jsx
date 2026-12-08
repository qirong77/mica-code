import { findImageReferences } from './chat-paths'
import { IconLoader2 } from '@tabler/icons-react'
import { runtimeUrl } from './runtime-url'

/**
 * 输入框里的图片素材：`[Image](路径)` 引用 → 可点缩略图。**凡是渲染输入草稿的地方
 * 都共用这一份**（行为必须一致，图片粘贴也该一样能用）。
 *
 * 抽成独立文件是因为消费者是平级组件，从 ChatView 导出会让它们反过来 import 对话区、
 * 形成循环依赖。
 */

/** 把草稿里的图片引用解析成页面真的能加载的地址（本地路径在 http 部署下走 /api/image）。 */
export function resolveImageSource(source) {
  const value = String(source || '').trim()
  if (!value) return ''
  if (/^(https?:|data:|blob:|file:)/i.test(value)) return value
  const homeDir = typeof window !== 'undefined' ? window.mica?.homeDir || '' : ''
  const expanded = value.startsWith('~/') && homeDir ? `${homeDir}${value.slice(1)}` : value
  if (/^(?:\/|[a-zA-Z]:[\\/])/.test(expanded)) {
    const normalized = expanded.replace(/\\/g, '/')
    // 浏览器无法加载 file://，HTTP 部署时改由服务端按路径回吐图片
    if (typeof window !== 'undefined' && window.mica?.isWeb) {
      return runtimeUrl(`/api/image?path=${encodeURIComponent(normalized)}`)
    }
    return `file://${encodeURI(normalized.startsWith('/') ? normalized : `/${normalized}`)}`
  }
  return expanded
}

export function ComposerImageStrip({ text, onPreview, pending = false, uploads = [] }) {
  const images = findImageReferences(text)
  if (!images.length && !pending && !uploads.length) return null
  return (
    <div
      className="chat-composer-images"
      aria-label="输入中的图片"
      aria-busy={pending || uploads.length > 0 || undefined}
    >
      {uploads.map((upload, index) => (
        <div key={index} className="chat-composer-image-pending" role="status" title={upload.name}>
          <IconLoader2 className="chat-composer-image-pending-icon" size={15} aria-hidden="true" />
          <span>
            {upload.phase === 'saving' || upload.phase === 'done'
              ? '正在保存附件…'
              : `正在上传附件… ${Math.floor((upload.loaded / upload.total) * 100)}%`}
          </span>
        </div>
      ))}
      {pending ? (
        <div className="chat-composer-image-pending" role="status" aria-label="正在处理图片">
          <IconLoader2 className="chat-composer-image-pending-icon" size={15} aria-hidden="true" />
          <span>正在处理图片…</span>
        </div>
      ) : null}
      {images.map((image) => (
        <button
          key={image.source}
          type="button"
          title="预览图片"
          onClick={() => onPreview?.(image.source, image.alt)}
        >
          <img src={resolveImageSource(image.source)} alt={image.alt} loading="lazy" />
        </button>
      ))}
    </div>
  )
}
