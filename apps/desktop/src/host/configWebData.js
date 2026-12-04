import { configWebActions as sharedActions } from '@packages/mica-config-ui/src/server/actions.ts'
import { runPluginAction as runPluginActionProcess } from '@packages/mica-config-ui/src/server/pluginAction.ts'
import { resolveMicaExecutable } from './mica-cli.js'
import { readBrowserControlDetails as readBrowserControlDetailsFromHost } from './browser-control.js'
import { readTerminalControlDetails as readTerminalControlDetailsFromHost } from './terminal-control.js'
import {
  openSystemSettings,
  pickDirectoryNative,
  readSystemChecks,
  requestSystemAccess,
  takeHeapSnapshot
} from './system-checks.js'
import { clearLogs, readPerformanceSummaryAsync } from './log.js'

/**
 * Desktop adds native capabilities around the same configuration/session
 * action table used by config-web. Everything data-facing stays in that shared
 * layer; this module never reimplements storage, role, skill, MCP or session
 * handlers.
 */
export const configWebActions = {
  ...sharedActions,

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

  readBrowserControlDetails: () => readBrowserControlDetailsFromHost(),
  readTerminalControlDetails: () => readTerminalControlDetailsFromHost(),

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
