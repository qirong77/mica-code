import { useEffect, useState } from 'react'
import { resolveImageSource } from './composer-images'

function previewImageSrc(path, version) {
  const base = resolveImageSource(path)
  if (!version) return base
  const separator = base.includes('?') ? '&' : '?'
  return `${base}${separator}v=${encodeURIComponent(String(version))}`
}

/**
 * 图片 / SVG 的只读渲染预览。
 *
 * 加载地址走 `resolveImageSource`（本地运行时统一走 `/api/image?path=`）：文件字节不经过
 * `files:read` 的 UTF-8 校验，二进制图片也能直接看。`version` 只在需要绕过缓存时传
 * （例如 SVG 改完源码保存后回到预览）。
 */
export function ImageFilePreview({ path, alt = '', version = '' }) {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [path, version])

  if (failed) {
    return (
      <div className="file-image-preview-error" role="alert">
        无法预览图片：文件可能不存在，或格式不受支持
      </div>
    )
  }

  return (
    <div className="file-image-preview">
      <img
        src={previewImageSrc(path, version)}
        alt={alt || path}
        draggable={false}
        onError={() => setFailed(true)}
      />
    </div>
  )
}
