import { useEffect, useState } from 'react'

export function SessionSyncStatus() {
  const [progress, setProgress] = useState(null)
  useEffect(() => {
    const stats = window.mica?.stats
    if (!stats) return
    let revision = 0
    let disposed = false
    const read = () => {
      const ticket = ++revision
      stats
        .sessionSyncProgress?.()
        .then((snapshot) => {
          if (!disposed && ticket === revision) setProgress(snapshot)
        })
        .catch(() => {})
    }
    const off = stats.onChanged?.((event) => {
      if (event?.reason !== 'session-sync') return
      revision += 1
      setProgress(event.progress)
    })
    window.addEventListener('mica:transport-resync', read)
    read()
    return () => {
      disposed = true
      off?.()
      window.removeEventListener('mica:transport-resync', read)
    }
  }, [])

  // Keep the live region mounted before its text changes. Only the visual
  // status line appears while busy; it never layers over the scroll view.
  return (
    <div className="session-sync-status" role="status" aria-live="polite">
      {progress && (
        <span className="session-sync-status-label">
          <span className="session-sync-status-dot" aria-hidden="true" />
          {progress.direction === 'pull' ? '正在下载' : '正在上传'}
          {progress.count > 0 ? ` ${progress.count} 项` : ''}
        </span>
      )}
    </div>
  )
}
