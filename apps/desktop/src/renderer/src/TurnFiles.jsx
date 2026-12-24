import { useContext, useState } from 'react'
import {
  IconCopy,
  IconFileCode,
  IconFileDiff,
  IconFileMinus,
  IconFileText,
  IconFolderOpen,
  IconPhoto
} from '@tabler/icons-react'
import { ArcoAction, ArcoPopover } from '@mica-config-ui/web'
import { ChatPathContext } from './PathToken'
import { isImagePath } from './chat-paths'
import { copyText } from './transport'
import { notify } from './notify'

const labels = { add: 'Added', update: 'Updated', move: 'Moved', delete: 'Deleted', write: 'Written' }

function FileRow({ file: { path, action }, onClose }) {
  const actions = useContext(ChatPathContext)
  const resolved = actions?.resolvePath?.(path) || path
  const parts = path.split(/[\\/]/)
  const name = parts.pop()
  const directory = parts.slice(-2).join('/')
  const removed = action === 'delete'
  const Icon = removed ? IconFileMinus : isImagePath(path) ? IconPhoto : /\.(?:md|txt|pdf|docx?)$/i.test(name) ? IconFileText : IconFileCode
  const copy = async () => {
    const ok = await copyText(resolved)
    notify({ key: 'file-path', level: ok ? 'success' : 'error', text: ok ? 'File path copied' : 'Could not copy path', timeout: 1600 })
  }
  return (
    <div className="turn-file" data-action={action}>
      <ArcoAction
        type="button"
        className="turn-file-open mica-arco-row"
        disabled={removed || !actions?.openFile}
        title={removed ? `Deleted: ${resolved}` : `Preview current file: ${resolved}`}
        onClick={() => {
          actions.openFile(resolved)
          onClose?.()
        }}
      >
        <Icon size={16} stroke={1.6} aria-hidden="true" />
        <strong>{name}</strong>
        <span>{directory}</span>
      </ArcoAction>
      <div className="turn-file-actions">
        {!removed && actions?.reveal && (
          <ArcoAction type="button" iconOnly onClick={() => actions.reveal(resolved)} title="Reveal in folder" aria-label={`Reveal ${name}`}>
            <IconFolderOpen size={14} />
          </ArcoAction>
        )}
        <ArcoAction type="button" iconOnly onClick={copy} title="Copy path" aria-label={`Copy path for ${name}`}>
          <IconCopy size={14} />
        </ArcoAction>
      </div>
      <span className="turn-file-action">{labels[action]}</span>
    </div>
  )
}

export function TurnFiles({ files }) {
  const [open, setOpen] = useState(false)
  const count = files.length
  return (
    <ArcoPopover
      className="turn-files-popover mica-picker-surface"
      content={
        <div
          className="turn-files"
          role="group"
          aria-label="Files recorded this turn"
          data-tab-default="allow"
        >
          <div
            className="turn-files-head"
            title="Successful write and patch receipts only. Click a file to inspect its current contents on disk."
          >
            Files changed this turn
          </div>
          {files.map((file) => (
            <FileRow key={file.path} file={file} onClose={() => setOpen(false)} />
          ))}
        </div>
      }
      popupVisible={open}
      onVisibleChange={setOpen}
      // 用户要的是「点了才看」：图标就挨着 Fork，悬停不自己弹出一张表。
      trigger={['click']}
      position="top"
      escToClose
      triggerProps={{ showArrow: false, popupAlign: { bottom: 6 } }}
      getPopupContainer={() => document.body}
      // Arco 默认给浮层 inline 的 max-width: 350px，会把文件名挤成省略号；
      // 宽度只能在这里一起写，外层 CSS 的 max-width 压不过内联值。
      style={{
        zIndex: 10000,
        width: 'min(440px, calc(100vw - 32px))',
        maxWidth: 'min(440px, calc(100vw - 32px))'
      }}
    >
      <ArcoAction
        type="button"
        className={`chat-message-files${open ? ' is-open' : ''}`}
        aria-label={`${count} ${count === 1 ? 'file' : 'files'} changed this turn`}
        aria-expanded={open}
        title={`${count} ${count === 1 ? 'file' : 'files'} changed this turn`}
      >
        <IconFileDiff size={14} aria-hidden="true" />
        <span>
          {count} {count === 1 ? 'file' : 'files'} changed
        </span>
      </ArcoAction>
    </ArcoPopover>
  )
}
