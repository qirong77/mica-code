import { ArcoAction } from '@mica-config-ui/web'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { createFileLinkProvider, openWebLink } from './terminal-links'
import { softKeyboardFallbackKey } from './terminal-keys'
import { useLatest } from './hooks'
import { currentThemeName, subscribeTheme } from './theme'
import { terminalThemeFor } from './terminal-theme'
import { createTerminalResync } from './terminal-resync'

/* xterm 6's core only ships the DOM renderer (rows are spans inside .xterm-rows;
   the single real <canvas> is the overview ruler), and it takes colors from this
   options object instead of CSS custom properties. Every theme's table lives in
   terminal-theme.js — the terminal control window reads the same one. */

export const SIDEBAR_TRANSITION_MS = 150
const SIDEBAR_FIT_SETTLE_MS = SIDEBAR_TRANSITION_MS + 20

export const PANE_MICA = 'mica'
export const PANE_TERMINAL = 'terminal'

export function ptyIdFor(sessionId, pane) {
  return `${sessionId}:${pane}`
}

function parsePtyId(ptyId) {
  const index = ptyId.lastIndexOf(':')
  if (index > 0) return { sessionId: ptyId.slice(0, index), pane: ptyId.slice(index + 1) }
  return { sessionId: ptyId, pane: PANE_MICA }
}

function interceptTerminalKey(event, id) {
  const key = event.key.toLowerCase()
  const mod = event.metaKey || event.ctrlKey
  const plain = !event.altKey && !event.shiftKey
  let data = null

  if (!mod && !event.altKey && event.shiftKey && key === 'enter') data = '\x1b[13;2u'
  else if (mod && plain && key === 'backspace') data = '\x15'
  else if (mod && plain && key === 'delete') data = '\x01\x0b'
  else if (mod && plain && key === 'arrowleft') data = '\x01'
  else if (mod && plain && key === 'arrowright') data = '\x05'
  else if (!mod && event.altKey && !event.shiftKey && key === 'backspace') data = '\x1b\x7f'
  else if (!mod && event.altKey && !event.shiftKey && key === 'delete') data = '\x1bd'
  else if (!mod && event.altKey && !event.shiftKey && key === 'arrowleft') data = '\x1bb'
  else if (!mod && event.altKey && !event.shiftKey && key === 'arrowright') data = '\x1bf'

  if (data === null) return
  event.preventDefault()
  event.stopImmediatePropagation()
  window.mica.terminal.write(id, data)
}

function TerminalPane({ ptyId, sessionId, active, onRegister, onRead }) {
  const hostRef = useRef(null)
  const onReadRef = useLatest(onRead)

  useEffect(() => {
    const host = hostRef.current
    const build = window.mica.windowsBuildNumber
    const windowsPty =
      window.mica.platform === 'win32' && Number.isInteger(build)
        ? { backend: build >= 18309 ? 'conpty' : 'winpty', buildNumber: build }
        : null
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily:
        '"JetBrains Mono", "Cascadia Code", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
      theme: terminalThemeFor(currentThemeName()),
      allowProposedApi: true,
      ...(windowsPty ? { windowsPty } : {})
    })
    const fit = new FitAddon()
    const unicode = new Unicode11Addon()
    term.loadAddon(fit)
    term.loadAddon(unicode)
    term.loadAddon(new WebLinksAddon((event, url) => openWebLink(event, url, window.mica.platform)))
    term.unicode.activeVersion = '11'
    term.open(host)
    // 主题切换只换 xterm 的 options.theme，不重建终端：屏幕缓冲、PTY 与滚动位置都不能丢。
    const unsubscribeTheme = subscribeTheme((theme) => {
      term.options.theme = terminalThemeFor(theme)
    })
    term.registerLinkProvider(createFileLinkProvider(term, ptyId, window.mica.platform))

    // 触屏软键盘没有 keypress 兜底，xterm 会丢掉空格与 A–Z（见 terminal-keys.js 的
    // softKeyboardFallbackKey）。桌面端这些键由 xterm 自己的 keypress 路径处理，不动。
    const softKeyboard = window.matchMedia('(pointer: coarse)').matches

    const input = term.onData((data) => {
      window.mica.terminal.write(ptyId, data)
      onReadRef.current(sessionId, 'input')
    })
    const scroll = term.onScroll(() => onReadRef.current(sessionId, 'scroll'))
    const intercept = (event) => interceptTerminalKey(event, ptyId)
    const pointer = () => onReadRef.current(sessionId, 'pointer')
    host.addEventListener('keydown', intercept, true)
    host.addEventListener('keypress', intercept, true)
    host.addEventListener('pointerdown', pointer)
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const key = event.key.toLowerCase()
      const mod = event.metaKey || event.ctrlKey
      if (mod && !event.altKey && !event.shiftKey && (key === 'k' || key === 'l')) {
        term.clear()
        window.mica.terminal
          .clear(ptyId)
          .catch((error) => console.error('clear terminal failed', error))
        return false
      }
      if (softKeyboard) {
        const fallback = softKeyboardFallbackKey(event)
        if (fallback !== null) {
          event.preventDefault()
          term.input(fallback)
          return false
        }
      }
      return true
    })

    const entry = { term, fit, el: host, ready: false, creating: null, lastPtySize: null }
    onRegister(ptyId, entry)
    return () => {
      onRegister(ptyId, null)
      input.dispose()
      scroll.dispose()
      host.removeEventListener('keydown', intercept, true)
      host.removeEventListener('keypress', intercept, true)
      host.removeEventListener('pointerdown', pointer)
      unsubscribeTheme()
      term.dispose()
    }
  }, [ptyId, sessionId, onReadRef, onRegister])

  return (
    <div
      ref={hostRef}
      className={`terminal-pane absolute inset-0 overflow-hidden bg-canvas ${active ? 'block' : 'hidden'}`}
      data-id={ptyId}
    />
  )
}

export const TerminalHost = forwardRef(function TerminalHost(
  {
    nodes,
    activeId,
    visible,
    docked = false,
    height,
    sidebarCollapsed,
    pane = PANE_MICA,
    resolveCwd,
    commandFor,
    onRead,
    onMicaExit
  },
  ref
) {
  const hostRef = useRef(null)
  const entries = useRef(new Map())
  const [mountedIds, setMountedIds] = useState(() => (activeId ? [activeId] : []))
  const [mountedPanes, setMountedPanes] = useState(() => {
    const map = new Map()
    if (activeId) map.set(activeId, new Set([PANE_MICA]))
    return map
  })
  // 建 PTY 失败时面板会一直空着，用户只看到一块黑。把失败原因留在对应那一格，并给一次重试，
  // 否则只有控制台知道 shell 为什么没起来。
  const [failures, setFailures] = useState({})
  const activeRef = useLatest(activeId)
  const visibleRef = useLatest(visible)
  const paneRef = useLatest(pane)
  const resolveCwdRef = useLatest(resolveCwd)
  const commandForRef = useLatest(commandFor)
  const onReadRef = useLatest(onRead)
  const onMicaExitRef = useLatest(onMicaExit)
  const frameRef = useRef(null)
  const focusRef = useRef(false)
  const sidebarCollapsedRef = useRef(sidebarCollapsed)
  const suppressObservedFitRef = useRef(false)

  const activePane = useCallback(
    () => (paneRef.current === PANE_TERMINAL ? PANE_TERMINAL : PANE_MICA),
    [paneRef]
  )

  const reportFailure = useCallback((ptyId, error) => {
    const message = error instanceof Error ? error.message : String(error || '未知错误')
    setFailures((prev) => (prev[ptyId] === message ? prev : { ...prev, [ptyId]: message }))
  }, [])

  const clearFailure = useCallback((ptyId) => {
    setFailures((prev) => {
      if (!(ptyId in prev)) return prev
      const next = { ...prev }
      delete next[ptyId]
      return next
    })
  }, [])

  const measurable = useCallback(
    (entry, id) => {
      const { sessionId, pane: entryPane } = parsePtyId(id)
      return (
        visibleRef.current &&
        activeRef.current === sessionId &&
        activePane() === entryPane &&
        hostRef.current?.clientWidth > 0 &&
        hostRef.current?.clientHeight > 0 &&
        entry.el.clientWidth > 0 &&
        entry.el.clientHeight > 0
      )
    },
    [activePane, activeRef, visibleRef]
  )

  const syncPtySize = useCallback((id, entry) => {
    if (!entry.ready || entry.term.cols < 2 || entry.term.rows < 1) return
    const size = `${entry.term.cols}x${entry.term.rows}`
    if (entry.lastPtySize === size) return
    entry.lastPtySize = size
    window.mica.terminal
      .resize(id, entry.term.cols, entry.term.rows)
      .then((resized) => {
        if (!resized && entry.lastPtySize === size) entry.lastPtySize = null
      })
      .catch((error) => {
        if (entry.lastPtySize === size) entry.lastPtySize = null
        console.error('resize terminal failed', error)
      })
  }, [])

  const fitActive = useCallback(
    (focus = false) => {
      const sessionId = activeRef.current
      if (!sessionId) return
      const ptyId = ptyIdFor(sessionId, activePane())
      const entry = entries.current.get(ptyId)
      if (!entry || !measurable(entry, ptyId)) return
      try {
        entry.fit.fit()
        syncPtySize(ptyId, entry)
        if (focus && activeRef.current === sessionId) {
          entry.term.focus()
          onReadRef.current(sessionId, 'activate')
        }
      } catch (error) {
        console.error('fit terminal failed', error)
      }
    },
    [activePane, activeRef, measurable, onReadRef, syncPtySize]
  )

  const scheduleFit = useCallback(
    ({ focus = false } = {}) => {
      focusRef.current ||= focus
      if (frameRef.current !== null) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        const shouldFocus = focusRef.current
        focusRef.current = false
        fitActive(shouldFocus)
      })
    },
    [fitActive]
  )

  const activate = useCallback(
    async (sessionId, pane = activePane(), focus = true, cwdOverride = null) => {
      const ptyId = ptyIdFor(sessionId, pane)
      const entry = entries.current.get(ptyId)
      if (!entry) return
      if (!entry.ready && !entry.creating) {
        let dimensions = null
        if (measurable(entry, ptyId)) {
          entry.fit.fit()
          dimensions = { cols: entry.term.cols, rows: entry.term.rows }
        }
        const exitVersion = entry.exitVersion || 0
        // 换目录走的是 dispose → activate 这条路：上一次 dispose 留下的标记要让开，
        // 否则新 PTY 的数据能进来、断线重连的快照却被当成「正在销毁」拒绝。
        entry.disposing = false
        entry.creating = window.mica.terminal.create({
          id: ptyId,
          ...(pane === PANE_MICA ? { command: commandForRef.current(sessionId) || 'mica' } : {}),
          ...(cwdOverride || resolveCwdRef.current(sessionId)
            ? { cwd: cwdOverride || resolveCwdRef.current(sessionId) }
            : {}),
          // 归属会话：终端里手跑的 mica / curl 开出来的受控浏览器要挂到这条会话的图标上
          ...(sessionId ? { sessionId } : {}),
          ...(dimensions?.cols && dimensions?.rows ? dimensions : {})
        })
        try {
          const result = await entry.creating
          entry.ready = (entry.exitVersion || 0) === exitVersion
          clearFailure(ptyId)
          entry.lastPtySize =
            !result?.reused && dimensions ? `${dimensions.cols}x${dimensions.rows}` : null
          // 接上别人已经开着的终端：把服务端记住的尾部输出回放出来，屏幕才对得上
          if (result?.reused && result.replay) entry.term.write(result.replay)
        } finally {
          entry.creating = null
        }
      }
      if (activeRef.current === sessionId && activePane() === pane) {
        scheduleFit({ focus })
      }
    },
    [activePane, activeRef, clearFailure, commandForRef, measurable, resolveCwdRef, scheduleFit]
  )

  const register = useCallback(
    (ptyId, entry) => {
      if (entry) {
        entries.current.set(ptyId, entry)
        entry.resync = createTerminalResync({
          snapshot: async () => {
            if (entry.creating) await entry.creating
            return window.mica.terminal.snapshot(ptyId)
          },
          isCurrent: () => entries.current.get(ptyId) === entry && !entry.disposing,
          reset: (replay) => new Promise((resolve) => {
            // Wait for xterm's queued writes before resetting its parser and screen.
            entry.term.write('', () => {
              if (entries.current.get(ptyId) === entry && !entry.disposing) {
                entry.term.reset()
                if (replay) entry.term.write(replay)
                entry.ready = true
              }
              resolve()
            })
          }),
          data: ({ data }) => entry.term.write(data),
          exit: () => {
            if (!entry.ready && !entry.creating) return
            entry.exitVersion = (entry.exitVersion || 0) + 1
            entry.ready = false
            entry.lastPtySize = null
            const { sessionId, pane } = parsePtyId(ptyId)
            if (pane === PANE_MICA) {
              if (!entry.disposing) onMicaExitRef.current?.(sessionId)
            } else entry.term.writeln('\r\n[process exited]')
          }
        })
        const { sessionId, pane: entryPane } = parsePtyId(ptyId)
        if (activeRef.current === sessionId && activePane() === entryPane) {
          activate(sessionId, entryPane).catch((error) => {
            console.error('create terminal failed', error)
            reportFailure(ptyId, error)
          })
        }
      } else entries.current.delete(ptyId)
    },
    [activate, activePane, activeRef, onMicaExitRef, reportFailure]
  )

  const retry = useCallback(
    (ptyId) => {
      const { sessionId, pane: entryPane } = parsePtyId(ptyId)
      clearFailure(ptyId)
      activate(sessionId, entryPane, true).catch((error) => {
        console.error('retry terminal failed', error)
        reportFailure(ptyId, error)
      })
    },
    [activate, clearFailure, reportFailure]
  )

  useImperativeHandle(
    ref,
    () => ({
      activate(sessionId, options = {}) {
        return activate(sessionId, activePane(), true, options?.cwd || null)
      },
      // 移动端键栏与补发按键共用这条通道：term.input 会走 onData，和键盘敲出来的
      // 字符是同一条路（含写入 PTY 与 onRead 记账）。
      input(data) {
        const sessionId = activeRef.current
        if (!sessionId) return
        entries.current.get(ptyIdFor(sessionId, activePane()))?.term.input(data)
      },
      async getCwd(sessionId = activeRef.current) {
        if (!sessionId) return null
        return (
          (await window.mica.terminal.getCwd(ptyIdFor(sessionId, activePane()))) ||
          resolveCwdRef.current(sessionId)
        )
      },
      async dispose(sessionId) {
        const ids = [ptyIdFor(sessionId, PANE_MICA), ptyIdFor(sessionId, PANE_TERMINAL), sessionId]
        for (const ptyId of ids) {
          const entry = entries.current.get(ptyId)
          if (entry) {
            // 刚打开就换目录时 create 可能还在路上：等它落地再杀，否则新的 create
            // 会在 dispose 之后才完成，把「已重开」的终端又留在旧目录。
            if (entry.creating) {
              try {
                await entry.creating
              } catch {
                // 建失败的那次由 activate 的失败提示负责，这里只关心顺序
              }
            }
            entry.ready = false
            entry.lastPtySize = null
            entry.disposing = true
          }
          try {
            await window.mica.terminal.dispose(ptyId)
          } catch (error) {
            console.error('dispose terminal failed', error)
          }
        }
      },
      fit: scheduleFit
    }),
    [activate, activePane, activeRef, resolveCwdRef, scheduleFit]
  )

  useEffect(() => {
    if (activeId) {
      setMountedIds((ids) => (ids.includes(activeId) ? ids : [...ids, activeId]))
      setMountedPanes((prev) => {
        if (prev.has(activeId)) return prev
        const next = new Map(prev)
        next.set(activeId, new Set([PANE_MICA]))
        return next
      })
      activate(activeId, activePane()).catch((error) => {
        console.error('activate terminal failed', error)
        reportFailure(ptyIdFor(activeId, activePane()), error)
      })
    }
  }, [activate, activeId, activePane, reportFailure])

  useEffect(() => {
    if (!activeId) return undefined
    const current = pane === PANE_TERMINAL ? PANE_TERMINAL : PANE_MICA
    setMountedPanes((prev) => {
      const panes = prev.get(activeId)
      if (panes && panes.has(current)) return prev
      const next = new Map(prev)
      next.set(activeId, panes ? new Set([...panes, current]) : new Set([current]))
      return next
    })
    activate(activeId, current).catch((error) => {
      console.error('activate pane failed', error)
      reportFailure(ptyIdFor(activeId, current), error)
    })
    return undefined
  }, [activate, activeId, pane, reportFailure])

  useEffect(() => {
    const valid = new Set(nodes.map((node) => node.id))
    setMountedIds((ids) => ids.filter((id) => valid.has(id)))
    setMountedPanes((prev) => {
      const next = new Map(prev)
      for (const id of next.keys()) {
        if (!valid.has(id)) next.delete(id)
      }
      return next
    })
  }, [nodes])

  useEffect(() => {
    scheduleFit({ focus: visible })
  }, [activeId, scheduleFit, visible])

  useLayoutEffect(() => {
    if (sidebarCollapsedRef.current === sidebarCollapsed) return
    sidebarCollapsedRef.current = sidebarCollapsed
    suppressObservedFitRef.current = true

    // The app shell animates its grid columns for 150ms. Fitting on every
    // ResizeObserver notification would resize the PTY repeatedly and make
    // full-screen terminal apps repaint for every intermediate column count.
    const timer = window.setTimeout(() => {
      suppressObservedFitRef.current = false
      scheduleFit()
    }, SIDEBAR_FIT_SETTLE_MS)

    return () => {
      clearTimeout(timer)
      suppressObservedFitRef.current = false
    }
  }, [scheduleFit, sidebarCollapsed])

  useEffect(() => {
    const offData = window.mica.terminal.onData((event) =>
      entries.current.get(event.id)?.resync.receive({ ...event, type: 'data' })
    )
    const offExit = window.mica.terminal.onExit((event) =>
      entries.current.get(event.id)?.resync.receive({ ...event, type: 'exit' })
    )
    const resync = () => {
      for (const entry of entries.current.values()) {
        if (!entry.ready && !entry.creating) continue
        entry.resync.resync().catch((error) => console.error('resync terminal failed', error))
      }
    }
    window.addEventListener('mica:transport-resync', resync)
    return () => {
      offData?.()
      offExit?.()
      window.removeEventListener('mica:transport-resync', resync)
    }
  }, [onMicaExitRef])

  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (!suppressObservedFitRef.current) scheduleFit()
    })
    if (hostRef.current) observer.observe(hostRef.current)
    let query
    const onRatio = () => {
      // eslint-disable-next-line no-use-before-define -- 只在 dppx 变化时回调，那时 bindRatio 早已定义
      bindRatio()
      scheduleFit()
    }
    const bindRatio = () => {
      query?.removeEventListener('change', onRatio)
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      query.addEventListener('change', onRatio, { once: true })
    }
    bindRatio()
    return () => {
      observer.disconnect()
      query?.removeEventListener('change', onRatio)
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    }
  }, [scheduleFit])

  return (
    <section
      ref={hostRef}
      className={`relative min-h-0 overflow-hidden bg-canvas no-drag ${docked ? 'shrink-0' : 'flex-1'} ${visible ? '' : 'hidden'}`}
      style={docked ? { height } : undefined}
    >
      {mountedIds.map((sessionId) => {
        const isActiveSession = sessionId === activeId
        const panes = mountedPanes.get(sessionId) || new Set([PANE_MICA])
        return (
          <div
            key={sessionId}
            className={`absolute inset-0 min-h-0 bg-canvas ${isActiveSession ? 'block' : 'hidden'}`}
          >
            {panes.has(PANE_MICA) && (
              <TerminalPane
                ptyId={ptyIdFor(sessionId, PANE_MICA)}
                sessionId={sessionId}
                active={isActiveSession && pane === PANE_MICA}
                onRegister={register}
                onRead={(id, reason) => id === activeRef.current && onReadRef.current(id, reason)}
              />
            )}
            {panes.has(PANE_TERMINAL) && (
              <TerminalPane
                ptyId={ptyIdFor(sessionId, PANE_TERMINAL)}
                sessionId={sessionId}
                active={isActiveSession && pane === PANE_TERMINAL}
                onRegister={register}
                onRead={(id, reason) => id === activeRef.current && onReadRef.current(id, reason)}
              />
            )}
            {[PANE_MICA, PANE_TERMINAL].map((entryPane) => {
              const ptyId = ptyIdFor(sessionId, entryPane)
              const failure = panes.has(entryPane) ? failures[ptyId] : null
              if (!failure) return null
              const shown = isActiveSession && pane === entryPane
              return (
                <div
                  key={`${ptyId}-failure`}
                  className={`absolute inset-0 grid place-items-center bg-canvas px-6 text-center ${shown ? '' : 'hidden'}`}
                >
                  <div className="max-w-md space-y-2 text-xs text-fg-soft">
                    <div className="text-fg-strong">终端未能启动</div>
                    <div className="break-words text-fg-muted">{failure}</div>
                    <ArcoAction
                      type="button"
                      className=" px-2 py-1 transition-colors "
                      onClick={() => retry(ptyId)}
                    >
                      重试
                    </ArcoAction>
                  </div>
                </div>
              )
            })}
          </div>
        )
      })}
    </section>
  )
})
