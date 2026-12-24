import { useContext, useState } from 'react'
import { IconChevronDown, IconCopy, IconFileCode, IconFileMinus, IconFileText, IconFolderOpen, IconPhoto } from '@tabler/icons-react'
import { ArcoAction } from '@mica-config-ui/web'
import { ChatPathContext } from './PathToken'
import { isImagePath } from './chat-paths'
import { copyText } from './transport'
import { notify } from './notify'
import Collapse from './Collapse'

const labels = { add: 'Added', update: 'Updated', move: 'Moved', delete: 'Deleted', write: 'Written' }
const previewLimit = 3

function FileRow({ file: { path, action } }) {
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
        onClick={() => actions.openFile(resolved)}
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
  const row = (file) => <FileRow key={file.path} file={file} />
  return (
    <section className="turn-files" aria-label="Files recorded this turn" data-no-chat-focus data-tab-default="allow">
      <div className="turn-files-head" title="Successful write and patch receipts only. Click a file to inspect its current contents on disk.">
        {files.length} {files.length === 1 ? 'file' : 'files'} recorded this turn
      </div>
      {files.slice(0, previewLimit).map(row)}
      {files.length > previewLimit && (
        <>
          <Collapse open={open}><div className="turn-files-more" inert={!open}>{files.slice(previewLimit).map(row)}</div></Collapse>
          <ArcoAction type="button" className="turn-files-toggle mica-arco-row" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Show fewer files' : `${files.length - previewLimit} more ${files.length - previewLimit === 1 ? 'file' : 'files'}`}
            <IconChevronDown size={13} />
          </ArcoAction>
        </>
      )}
    </section>
  )
}
