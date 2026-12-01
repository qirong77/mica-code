import { useEffect, useRef, useState } from 'react'
import { Monitor, Plus } from 'lucide-react'
import { deviceCatalogError, deviceRows } from './device-list.js'

function errorText(problem) {
  if (!problem) return ''
  if (typeof problem === 'string') return problem
  return String(problem.message ?? problem)
}

export function ConnectedDeviceList({ catalog, loading, error, onSelect, onAdd }) {
  const devices = deviceRows(catalog).filter((device) => device.online)
  return (
    <>
      {error ? <div className="quick-pick-notice" role="alert">{error}</div> : null}
      <div className="quick-pick-list" aria-busy={loading}>
        <button type="button" className="quick-pick-option mica-picker-row is-selected"
          title="在当前电脑上运行" onClick={() => onSelect(null)}>
          <Monitor size={15} />
          <span className="mica-picker-label">本机</span>
          <span className="mica-picker-meta">当前</span>
        </button>
        {!devices.length && !error ? (
          <p className="quick-pick-empty" role="status">{loading ? '正在读取设备…' : '暂无已注册设备'}</p>
        ) : null}
        {devices.map((device) => (
          <button key={device.deviceId} type="button" className="quick-pick-option mica-picker-row"
            title={device.name} onClick={() => onSelect(device)}>
            <Monitor size={15} />
            <span className="mica-picker-label">{device.name}</span>
            <span className="mica-picker-meta">已连接</span>
          </button>
        ))}
      </div>
      <footer className="quick-pick-foot">
        <button type="button" className="quick-pick-option mica-picker-row" onClick={onAdd}>
          <Plus size={15} />
          <span className="mica-picker-label">添加设备</span>
        </button>
      </footer>
    </>
  )
}

export function Composer({ api, isMobile, onOpenSettings, QuickPickDialog }) {
  const [open, setOpen] = useState(false)
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const triggerRef = useRef(null)
  const panelRef = useRef(null)

  useEffect(() => {
    if (!open) return
    panelRef.current?.focus()
    let current = true
    setLoading(true)
    void api.launcher.request('devices').then((data) => {
      if (!current) return
      setCatalog(data)
      setError(deviceCatalogError(data))
    }).catch((problem) => {
      if (!current) return
      setCatalog(null)
      setError(errorText(problem))
    }).finally(() => {
      if (current) setLoading(false)
    })
    return () => { current = false }
  }, [api, open])

  const close = () => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  return (
    <>
      <button ref={triggerRef} type="button" className="arco-btn chat-context-action cloud-sync-device-trigger"
        aria-haspopup="dialog" aria-label="设备：本机" aria-expanded={open}
        title="选择设备（当前仅支持本机对话）"
        onClick={() => {
          setError('')
          setOpen((value) => !value)
        }}>
        <Monitor size={15} />{isMobile ? null : <span>本机</span>}
      </button>
      {open && (
        <QuickPickDialog title="已注册设备" icon={<Monitor size={15} />} anchorRef={triggerRef}
          portal ref={panelRef} tabIndex={-1} onBackdrop={close}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              close()
              return
            }
            if (!['Tab', 'ArrowDown', 'ArrowUp'].includes(event.key)) return
            const buttons = Array.from(event.currentTarget.querySelectorAll('button:not([disabled])'))
            const index = buttons.indexOf(document.activeElement)
            const back = event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)
            event.preventDefault()
            buttons[back && index < 0 ? buttons.length - 1 : (index + (back ? -1 : 1) + buttons.length) % buttons.length]?.focus()
          }}>
          <ConnectedDeviceList
            catalog={catalog}
            loading={loading}
            error={error}
            onSelect={(device) => {
              if (!device) {
                close()
                return
              }
              setError('当前功能还未实现')
            }}
            onAdd={() => { close(); onOpenSettings() }}
          />
        </QuickPickDialog>
      )}
    </>
  )
}
