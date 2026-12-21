import { configWebActions as sharedActions } from '@packages/mica-config-ui/src/server/actions.ts'
import { runPluginAction as runPluginActionProcess } from '@packages/mica-config-ui/src/server/pluginAction.ts'
import { resolveMicaExecutable } from './mica-cli.js'
import {
  openSystemSettings,
  pickDirectoryNative,
  readSystemChecks,
  requestSystemAccess,
  takeHeapSnapshot
} from './system-checks.js'
import { clearLogs, readPerformanceSummaryAsync } from './log.js'
import {
  SESSION_SERVICE_PLUGIN_ID,
  sessionServiceSettingsChanged
} from '@packages/mica-config/sessionServiceConfig.js'
import { requestRuntimeRestart } from './runtime-restart.js'

/**
 * Desktop adds native capabilities around the same configuration/session
 * action table used by config-web. Everything data-facing stays in that shared
 * layer; this module never reimplements storage, role, skill, MCP or session
 * handlers.
 */
export const configWebActions = {
  ...sharedActions,

  // Session Service selection is pinned for the lifetime of the runtime so a
  // live session can never mix local and cloud storage. Desktop can still make
  // the setting feel live: after the write succeeds, the runtime restarts at a
  // safe boundary and the Electron shell reloads the page automatically.
  writePluginSettings: (input) => {
    const result = sharedActions.writePluginSettings(input)
    if (input?.id === SESSION_SERVICE_PLUGIN_ID && sessionServiceSettingsChanged()) {
      requestRuntimeRestart('mica-server 设置已更新')
    }
    return result
  },

  setPluginEnabled: (input) => {
    const result = sharedActions.setPluginEnabled(input)
    if (input?.id === SESSION_SERVICE_PLUGIN_ID && sessionServiceSettingsChanged()) {
      requestRuntimeRestart('mica-server 插件状态已更新')
    }
    return result
  },

  runPluginAction: (input) =>
    runPluginActionProcess(
      {
        id: text(input, 'id'),
        action: text(input, 'action'),
        cwd: typeof input?.cwd === 'string' && input.cwd ? input.cwd : undefined,
        values: optionalStringRecord(input?.values)
      },
      { cliPath: resolveMicaExecutable() ?? undefined }
    ),

  readDesktopChecks: () => readSystemChecks(),
  openDesktopSettings: (input) => openSystemSettings(text(input, 'pane')),
  requestDesktopAccess: (input) => requestSystemAccess(text(input, 'id')),
  pickDirectory: (input) =>
    pickDirectoryNative({
      title: optionalText(input, 'title'),
      defaultPath: optionalText(input, 'defaultPath')
    }),

  readPerformanceDetails: (input) => readPerformanceSummaryAsync(input ?? {}),
  clearPerformanceLogs: () => clearLogs(),
  takeHeapSnapshot: (input) => takeHeapSnapshot({ windowId: input?.windowId })
}

export function isConfigWebAction(action) {
  return typeof action === 'string' && Object.hasOwn(configWebActions, action)
}

export function runConfigWebAction(action, input) {
  if (!isConfigWebAction(action)) throw new Error(`未知的配置操作：${String(action)}`)
  return configWebActions[action](input ?? {})
}

function text(input, field) {
  const value = input?.[field]
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`)
  return value
}

function optionalText(input, field) {
  const value = input?.[field]
  if (value === undefined) return ''
  return text(input, field)
}

function optionalStringRecord(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('values 必须是对象')
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => typeof entry === 'string')
  )
}
