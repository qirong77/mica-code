// Only actual view dispatches are measured (cache hits/coalesced callers are not).
// First output is an observable startup milestone, not a host-ready notification.
export function createPanelTiming({
  now = () => performance.now(),
  log,
  slowMs = 500,
  intervalMs = 10_000
}) {
  // 不同插件不能互相吞掉慢调用。键来自客户端，限制格式、数量和频率。
  const buckets = new Map()
  const overflow = { lastLogAt: -Infinity, suppressed: 0 }
  return {
    start({ pluginId, joined = false, existing = false } = {}) {
      const started = now()
      return {
        dispatched(run) {
          const sent = now()
          return (ok) => {
            const finished = now()
            if (finished - started < slowMs) return
            const valid = typeof pluginId === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(pluginId)
            if (valid && buckets.size < 64 && !buckets.has(pluginId)) {
              buckets.set(pluginId, { lastLogAt: -Infinity, suppressed: 0 })
            }
            const bucket = buckets.get(pluginId) || overflow
            if (finished - bucket.lastLogAt < intervalMs) {
              bucket.suppressed = Math.min(bucket.suppressed + 1, 1_000_000)
              return
            }
            bucket.lastLogAt = finished
            const firstOutput = run?.firstHostOutputAt
            const spawn = run?.hostSpawnAt
            const ready = run?.hostReadyAt
            log({
              ...(bucket !== overflow ? { plugin: pluginId } : {}),
              ...(run?.child?.pid ? { hostPid: run.child.pid } : {}),
              host: existing ? 'existing' : 'spawned',
              joined,
              // 只计本请求与准备/握手的重叠时段，不能把已常驻几小时的宿主年龄当延迟。
              ...(spawn >= started && spawn <= sent
                ? { beforeSpawnMs: Math.round(spawn - started) }
                : {}),
              ...(ready >= started && ready <= finished && spawn != null
                ? { handshakeWaitMs: Math.round(ready - Math.max(spawn, started)) }
                : {}),
              preparationMs: Math.round(sent - started),
              roundTripMs: Math.round(finished - sent),
              // null: no output observed; zero: output preceded dispatch.
              firstOutputWaitMs:
                firstOutput == null || firstOutput > finished
                  ? null
                  : Math.round(Math.max(0, firstOutput - sent)),
              ok: ok === true,
              suppressed: bucket.suppressed
            })
            bucket.suppressed = 0
          }
        }
      }
    }
  }
}
