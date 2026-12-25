import { useBodyAnimation } from '@mica-config-ui/web'

/** 长正文只折起预览以外的部分。全文保持同一份 DOM，便于量行、选择和搜索。 */
export function CollapsePreview({ lines, open, children }) {
  return (
    <div
      className={
        lines ? `motion-collapse motion-collapse-preview${open ? ' is-expanded' : ''}` : undefined
      }
      style={lines ? { '--preview-height': `${lines}lh` } : undefined}
    >
      <div className={lines ? 'motion-collapse-clip' : undefined}>{children}</div>
    </div>
  )
}

/** 仅折起过程保留正文。收起后卸载，让文件树等深层内容保持懒加载。 */
export default function Collapse({ open, children, className = '', duration }) {
  const { mounted, foldProps } = useBodyAnimation(open)
  if (!mounted) return null

  return (
    <div
      {...foldProps}
      className={`motion-collapse${open ? ' is-expanded' : ''}${
        className ? ` ${className}` : ''
      }`}
      style={duration == null ? undefined : { '--collapse-duration': `${duration}ms` }}
    >
      <div className="motion-collapse-clip">
        <div className="motion-collapse-body">
          {typeof children === 'function' ? children() : children}
        </div>
      </div>
    </div>
  )
}
