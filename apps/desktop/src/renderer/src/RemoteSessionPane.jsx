import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Monitor, Send } from 'lucide-react'
import { remoteRows, remoteSendBlock } from './remote-transcript.js'
import { canChangeExecutionTarget, normalizeExecutionTarget } from './execution-target.js'

/**
 * 别的电脑上的会话：右侧换成这一层。
 *
 * 为什么不在 ChatView 里加分支：本地那份会拿 cwd 做路径校验、拿本机 provider 发消息，
 * 一条外机会话进到里面就会到处报「目录不存在」。这里只做三件事——把会话交给执行端、
 * 显示执行端推回来的事件、把输入送过去；文件/Git/能力选择/编辑器这些本地专属入口
 * 在这里根本不出现，所以不会误点。
 *
 * 全程经中转的加密帧：`pluginHost.launcherRequest` → 插件的工作区服务 → 中继长轮询。
 * 本机不直连对方，也不搬运任何文件。
 */
export function RemoteSessionPane({ node, machineName, target: draftTarget = null, onChangeTarget, onTargetUpdate, onSessionBound }) {
  const target = normalizeExecutionTarget(draftTarget)
  const deviceId = target?.deviceId || node?.remoteSource?.machineId || ''
  const cwd = target?.cwd || node?.cwd || ''
  const sessionId = node?.sessionId ?? ''
  const [conversationId, setConversationId] = useState('')
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [locked, setLocked] = useState(Boolean(node?.sessionId))
  const alive = useRef(0)
  const conversationIdRef = useRef(target?.conversationId || '')
  const scroller = useRef(null)

  const call = useCallback(
    (action, input) => window.mica.pluginHost.launcherRequest('cloud-sync', action, input),
    []
  )

  // 打开（或接回）会话：resumeSessionId 让执行端续跑原会话，不新建。
  useEffect(() => {
    if (!deviceId || !cwd || (!sessionId && !target)) {
      setError('这条会话缺少执行机器或目录，没法远程打开')
      return
    }
    const generation = ++alive.current
    let cancelled = false
    ;(async () => {
      try {
        const opened = await call('remoteOpen', {
          deviceId,
          cwd,
          ...(conversationIdRef.current ? { conversationId: conversationIdRef.current } : {}),
          ...(sessionId ? { resumeSessionId: sessionId } : {})
        })
        if (cancelled || generation !== alive.current) return
        const nextConversationId = opened?.conversationId ?? conversationIdRef.current
        conversationIdRef.current = nextConversationId
        setConversationId(nextConversationId)
        if (nextConversationId && nextConversationId !== target?.conversationId)
          onTargetUpdate?.({ ...target, conversationId: nextConversationId })
        setStatus(opened ?? null)
        setError(opened?.error ? String(opened.error) : '')
      } catch (problem) {
        if (!cancelled) setError(String(problem?.message ?? problem))
      }
    })()
    return () => {
      cancelled = true
      alive.current++
    }
  }, [call, cwd, deviceId, sessionId, target?.deviceId, target?.cwd])

  // 长轮询：服务端压着连接等新帧（25 秒），来帧立刻返回，渲染延迟和 WebSocket 同级。
  useEffect(() => {
    if (!conversationId) return
    const generation = alive.current
    let stopped = false
    ;(async () => {
      while (!stopped && generation === alive.current) {
        try {
          const next = await call('remotePoll', { conversationId, deviceId, cwd, sessionId })
          if (stopped || generation !== alive.current) return
          setStatus(next ?? null)
          setError(next?.error ? String(next.error) : '')
        } catch (problem) {
          if (stopped) return
          setError(String(problem?.message ?? problem))
          await new Promise((resolve) => setTimeout(resolve, 2000))
          continue
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    })()
    return () => {
      stopped = true
    }
  }, [call, conversationId, cwd, deviceId, sessionId])

  useEffect(() => {
    const bound = status?.sessionId
    if (bound && bound !== node?.sessionId) {
      setLocked(true)
      onSessionBound?.(node?.id, bound)
    }
  }, [node?.id, node?.sessionId, onSessionBound, status?.sessionId])

  const rows = useMemo(() => remoteRows(status?.events), [status])
  const blocked = !conversationId ? '正在连上那台电脑…' : remoteSendBlock(status)

  useEffect(() => {
    const element = scroller.current
    if (element) element.scrollTop = element.scrollHeight
  }, [rows.length, rows[rows.length - 1]?.text])

  const send = async () => {
    const message = text.trim()
    if (!message || blocked || sending) return
    setSending(true)
    setLocked(true)
    setText('')
    try {
      const next = await call('remoteSend', {
        conversationId,
        deviceId,
        cwd,
        text: message,
        requestId: crypto.randomUUID()
      })
      if (next) setStatus(next)
    } catch (problem) {
      setError(String(problem?.message ?? problem))
      setText(message)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2 text-[12px] text-fg-muted">
        <Monitor size={14} />
        <span className="font-medium text-fg">{machineName || target?.machineName || deviceId.slice(0, 8)}</span>
        <span className="truncate" title={cwd}>{cwd}</span>
        <span className="ml-auto shrink-0">{status?.peerOnline === false ? '不在线' : '远程执行'}</span>
        {canChangeExecutionTarget({ sessionId, locked }) && onChangeTarget ? (
          <button type="button" className="ml-2 shrink-0 text-fg-muted hover:text-fg"
            onClick={() => onChangeTarget?.(text)} title="更换执行设备">
            更换设备
          </button>
        ) : null}
      </header>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!rows.length ? (
          <p className="py-8 text-center text-[13px] text-fg-faint">
            {conversationId ? '这条会话还没有本轮消息，发一句试试' : '正在打开这条会话…'}
          </p>
        ) : null}
        <div className="mx-auto flex max-w-3xl flex-col gap-2">
          {rows.map((row) => (
            <div
              key={row.key}
              className={
                row.kind === 'user'
                  ? 'ml-auto max-w-[80%] whitespace-pre-wrap rounded-xl bg-fg/5 px-3 py-2 text-[13px]'
                  : row.kind === 'error'
                    ? 'whitespace-pre-wrap rounded-lg bg-danger/10 px-3 py-2 text-[13px] text-danger'
                    : row.kind === 'command'
                      ? 'whitespace-pre-wrap rounded-lg bg-fg/5 px-3 py-2 font-mono text-[12px] text-fg-muted'
                      : row.kind === 'done' || row.kind === 'notice'
                        ? 'text-[12px] text-fg-faint'
                        : 'whitespace-pre-wrap text-[13px] text-fg'
              }
            >
              {row.text}
              {row.sub ? <div className="mt-1 whitespace-pre-wrap text-[11px] text-fg-faint">{row.sub}</div> : null}
            </div>
          ))}
        </div>
      </div>

      <div className="border-t border-border px-4 py-3">
        {error ? <p className="mb-2 text-[12px] text-danger">{error}</p> : null}
        {!error && blocked ? <p className="mb-2 text-[12px] text-fg-faint">{blocked}</p> : null}
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            value={text}
            rows={2}
            placeholder={`发送到 ${machineName || '那台电脑'}（用它的运行环境与工具）`}
            className="min-h-[44px] flex-1 resize-none rounded-lg border border-border bg-transparent px-3 py-2 text-[13px] outline-none"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <button
            type="button"
            className="flex h-[36px] items-center gap-1 rounded-lg bg-accent px-3 text-[13px] text-white disabled:opacity-40"
            disabled={Boolean(blocked) || sending || !text.trim()}
            onClick={() => void send()}
          >
            <Send size={14} />
            发送
          </button>
        </div>
      </div>
    </div>
  )
}
