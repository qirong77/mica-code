import { MICA_METHODS } from '@packages/mica-runtime/codexProtocol.js'
import { unwrapHostResult } from './chat-capabilities.js'

/** Forward requests to the resident app-server. Host selection and turn state belong to chat.js. */
export function registerChatHostIpc(ipc, { runs, request, ensureCapabilityRun }) {
  function inputSignal(method) {
    return (event, { id } = {}) => {
      const run = runs.get(id)
      if (!run?.child?.stdin?.writable) return { ok: true, forwarded: false }
      run.sender = event.sender
      void request(run, method, {}).catch(() => {})
      return { ok: true, forwarded: true }
    }
  }
  ipc.handle('chat:input-activity', inputSignal(MICA_METHODS.inputActivity))
  ipc.handle('chat:input-focus', inputSignal(MICA_METHODS.inputFocus))

  function taskRequest(method, options) {
    return (event, payload = {}) => {
      const { id, taskId } = payload
      if (!id || !taskId) return { ok: false, error: '参数缺失' }
      const run = runs.get(id)
      if (run?.child) run.sender = event.sender
      return request(run, method, { taskId, ...options?.(payload) })
    }
  }
  ipc.handle(
    'chat:kill-background-task',
    taskRequest(MICA_METHODS.killBackgroundTask, ({ forceAfterMs }) =>
      forceAfterMs === undefined ? {} : { forceAfterMs }
    )
  )
  ipc.handle(
    'chat:background-task-output',
    taskRequest(MICA_METHODS.backgroundTaskOutput, ({ tailBytes }) =>
      tailBytes ? { tailBytes } : {}
    )
  )
  ipc.handle('chat:subagent-detail', taskRequest(MICA_METHODS.subagentTaskDetail))
  ipc.handle('chat:kill-subagent', taskRequest(MICA_METHODS.killSubagentTask))
  ipc.handle('chat:restart-subagent', taskRequest(MICA_METHODS.restartSubagentTask))

  async function sessionRequest(event, { id, sessionId, cwd }, method, params, role) {
    if (!id) return { ok: false, error: 'chat id 缺失' }
    if ('pluginId' in params && (typeof params.pluginId !== 'string' || !params.pluginId)) {
      return { ok: false, error: 'pluginId 缺失' }
    }
    const { run, error } = await ensureCapabilityRun(id, event, { sessionId, cwd, role })
    return run ? unwrapHostResult(await request(run, method, params)) : { ok: false, error }
  }
  ipc.handle('chat:capabilities', (event, payload = {}) =>
    sessionRequest(event, payload, MICA_METHODS.capabilitiesGet, {}, payload.role)
  )
  ipc.handle('chat:set-capabilities', (event, payload = {}) =>
    sessionRequest(
      event,
      payload,
      MICA_METHODS.capabilitiesSet,
      { selection: payload.selection },
      payload.role
    )
  )
  ipc.handle('chat:session-state', (event, payload = {}) =>
    sessionRequest(event, payload, MICA_METHODS.sessionStateGet, { pluginId: payload.pluginId })
  )
  ipc.handle('chat:set-session-state', (event, payload = {}) =>
    sessionRequest(event, payload, MICA_METHODS.sessionStateSet, {
      pluginId: payload.pluginId,
      value: payload.value ?? null
    })
  )
  ipc.handle('chat:plugin-settings', (event, payload = {}) =>
    sessionRequest(event, payload, MICA_METHODS.pluginSettingsGet, {})
  )
  ipc.handle('chat:set-plugin-settings', (event, payload = {}) =>
    sessionRequest(event, payload, MICA_METHODS.pluginSettingsSet, {
      pluginId: payload.pluginId,
      values: payload.values
    })
  )
}
