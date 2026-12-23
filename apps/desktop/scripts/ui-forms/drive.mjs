// Drive the single-page demo (see README.md): start the live mock turn on
// the seeded session, watch the phase A docks (background/wait snapshots),
// queue a message during round-2 reasoning, then freeze at the ask card.
// Required env: MICA_HOME, MICA_DESKTOP_USER_DATA (isolated, see README).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const PORT = Number(process.env.MICA_DESKTOP_PORT || 8907)
const BASE = `http://127.0.0.1:${PORT}`
const HOME = process.env.MICA_HOME
const USER_DATA = process.env.MICA_DESKTOP_USER_DATA
if (!HOME || !USER_DATA) throw new Error('MICA_HOME and MICA_DESKTOP_USER_DATA are required (isolated dirs, see README)')
const SESSION_ID = '20261223T130000Z-uiall1'
const workspace = `${HOME}/workspace`
const statePath = `${USER_DATA}/ui-state.json`
const readState = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { version: 1, keys: {} }
// Opening the preview before drive creates a renderer node for the seed. Snapshot
// reads are keyed by that node, not the session id, so use it for the whole turn.
const NODE = readState().keys?.workspace?.nodes?.find((node) => node.sessionId === SESSION_ID)?.id || 'one'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(`[drive ${new Date().toISOString().slice(11, 19)}]`, ...a)

async function invoke(channel, payload) {
  const res = await fetch(`${BASE}/api/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel, payload }) })
  const body = await res.json()
  if (!body.ok) throw new Error(`${channel}: ${body.error || 'invoke failed'}`)
  return body.result
}

async function waitFor(label, check, timeoutMs = 300_000) {
  const start = Date.now()
  for (;;) {
    try { const v = await check(); if (v) { log('OK', label, `(${(Date.now() - start) / 1000}s)`); return v } } catch (e) { /* keep polling */ }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await sleep(1500)
  }
}

const running = () => invoke('chat:is-running', { id: NODE })
const snap = (state, type) => (state?.snapshots || []).filter((r) => r.type === type).at(-1)

await waitFor('health', async () => { const r = await fetch(`${BASE}/api/health`); return r.ok ? await r.json() : null }, 30_000)

log('starting live turn')
const started = await invoke('chat:start', {
  id: NODE, sessionId: SESSION_ID, cwd: workspace,
  prompt: '[case:allforms] 演示一轮：挂计划、后台任务、等待、子代理，最后问我一个选择。',
  clientMessageId: 'one-live-1', maxTurns: 9999, role: null, model: null,
})
log('chat:start ->', JSON.stringify(started)?.slice(0, 200))

await waitFor('background tasks >=2', async () => {
  const s = await running(); return (snap(s, 'background_tasks')?.tasks?.length || 0) >= 2 ? s : null
})
await waitFor('wait_tasks >=1', async () => {
  const s = await running(); return (snap(s, 'wait_tasks')?.tasks?.length || 0) >= 1 ? s : null
})
// Phase A ends when the first wait_for times out (wait_tasks empties) while
// the turn is still running. Queue immediately: round-2 reasoning is next.
// The subagent is spawned in round 2, so it is checked after the freeze.
await waitFor('phase A wait cleared', async () => {
  const s = await running()
  if (s?.running === false) throw new Error('turn ended before queueing')
  return (snap(s, 'wait_tasks')?.tasks?.length || 0) === 0 ? s : null
}, 120_000)
log('queueing message during round-2 reasoning')
const queued = await invoke('chat:start', {
  id: NODE, sessionId: SESSION_ID, cwd: workspace,
  prompt: '排队中的下一条：等选择题答完再处理我。',
  clientMessageId: 'one-queue-1', maxTurns: 9999, role: null, model: null,
}).catch((e) => ({ error: e.message }))
log('queue result:', JSON.stringify(queued)?.slice(0, 300))

const freeze = await waitFor('ask card visible', async () => {
  const s = await running()
  const fromSnapshots = (s?.snapshots || []).find((row) => row.type === 'ask' && row.ask)
  if (fromSnapshots) return { state: { ask: fromSnapshots.ask, queuedItems: s.queuedItems } }
  const r = await invoke('chat:restore', { id: NODE, sessionId: SESSION_ID, preview: true })
  if (r?.state?.ask) return r
  const full = await invoke('chat:restore', { id: NODE, sessionId: SESSION_ID })
  return full?.state?.ask ? full : null
})
log('ask:', JSON.stringify(freeze.state.ask)?.slice(0, 400))
log('queuedItems:', JSON.stringify(freeze.state.queuedItems)?.slice(0, 300))
const sNow = await running()
for (const t of ['background_tasks', 'wait_tasks', 'subagent_tasks']) {
  log(`snapshot ${t}:`, JSON.stringify(snap(sNow, t)?.tasks)?.slice(0, 400))
}

// Point the workspace at this single node.
const stored = readState()
const ws = {
  version: 2, activeId: NODE, selectedId: NODE,
  nodes: [{ id: NODE, parent: '#', text: '[单页演示] 主对话区全部 UI 形态', type: 'terminal', cwd: workspace, sessionId: SESSION_ID, lastActiveAt: Date.now(), state: { opened: true, selected: true } }],
}
stored.keys = { ...(stored.keys || {}), workspace: ws }
writeFileSync(statePath, `${JSON.stringify(stored, null, 2)}\n`)
await invoke('ui-state:patch', { workspace: ws }).catch((e) => log('ui-state patch skipped:', e.message))
log('URL', `${BASE}/?session=${SESSION_ID}`)
writeFileSync(`${HOME}/ui-one-session.json`, JSON.stringify({ sessionId: SESSION_ID, ask: freeze.state.ask?.title, queued: freeze.state.queuedItems }, null, 2))
log('done')
