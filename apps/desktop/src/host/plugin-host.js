import { ipcMain } from 'electron'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { runPluginAction } from '@packages/mica-config-ui/src/server/pluginAction.ts'
import { probeRuntime } from './runtime-probe-core'
import { isValidPluginId } from './plugin-data-core'
import { readPagePluginData, readPluginDataVersion, writePluginData } from './plugin-data-store.js'
import { applyRemoteAccessPatch, describeRemoteAccess } from './remote-access.js'
import { resolveMicaExecutable } from './mica-cli'
import { readAnnotationOptions, replaceAnnotationOptions } from './session-annotations.js'
import { watchFile, unwatchFile } from 'node:fs'
import { join } from 'node:path'
import {
  officialDefaultDisabledPluginIds,
  officialPluginManifests
} from '@packages/mica-official-plugins/manifests.js'
import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js'
import { createPluginLauncherRuntime } from './plugin-launcher-runtime.js'
import { controlPluginLauncher } from './system-checks.js'
import { createPluginExperience } from '@packages/mica-plugin/PluginExperience.js'
import { createPluginLogger } from '@packages/mica-plugin/PluginLog.js'
import { createPluginSettingsStore } from '@packages/mica-plugin/PluginSettings.js'
import { observePluginOperation } from '@packages/mica-diagnostics/operation.js'

/**
 * 插件在桌面端的**能力面**（宿主只提供能力，不认识任何具体插件）。
 *
 * 插件的前端模块跑在页面里，有两件事自己做不到，只能请运行时代劳：
 *
 * - `plugin-host:probe`：探活某个地址上是不是一台 Mica Code 运行时。页面跨源
 *   `fetch('http://other:8787/api/health')` 受 CORS 限制读不到结果，所以由运行时去问。
 * - `plugin-host:read-data` / `plugin-host:write-data`：读写插件自己的那份数据文件
 *   （`$MICA_HOME/plugin-data/<pluginId>/data.json`，带 key 则是 `documents/<key>.json`）。
 *   页面没有文件系统；内容由插件自己定义，宿主不解析、不改写。
 * - `plugin-host:access-get` / `plugin-host:access-set`：运行时的**远程访问策略**（是否
 *   要求口令、口令是什么）。这是宿主自己的能力，不属于某个插件——任何要解释或调整「别的
 *   机器怎么进这台机器」的插件都读同一份，宿主的请求分派也读同一份。
 * - `plugin-host:run-action`：执行清单里声明过的一个动作（`refresh`、`register` …）。
 *   卡片能读能写数据，但「去干一件事」只能由插件自己的进程做，所以这里转给
 *   `mica plugin-action`——一次性的插件宿主，与配置页点按钮走的是同一条路。
 * - `plugin-host:read-annotations` / `plugin-host:write-annotations`：插件自己在会话行上
 *   画标记时用的那套色板（`session-annotations.json` 的 `options`）。这类「颜色和名字都由
 *   用户定义」的东西必须在页面里维护，而页面碰不到文件系统，所以整份替换由运行时做。
 *   宿主仍然不认识具体含义：它只搬运并归一化这份通用结构（内置标签走同一份，只是不经过页面）。
 *
 * 判断逻辑分别在 runtime-probe-core.js 与 plugin-data-core.js（纯函数，便于单测）。
 */

/**
 * 动作可能真的在干活（同步一批群、读一遍群公告），所以给它比配置页更宽的预算；
 * 插件自己应当在预算用完前交出部分结果，而不是干等到被掐断。
 */
const ACTION_TIMEOUT_MS = 180_000

function micaHome() {
  return process.env.MICA_HOME || resolveMicaHome()
}

export function registerPluginHostIpc({ bindSessionList, runSession } = {}) {
  const home = micaHome()
  const statePath = join(home, 'plugins-state.json')
  const experience = new Map()
  ipcMain.handle('plugin-host:experience', (_event, payload = {}) => {
    const manifest = officialPluginManifests.find((item) => item.id === payload.pluginId)
    if (
      !manifest ||
      readDisabledPluginIds({ path: statePath, defaultDisabled: officialDefaultDisabledPluginIds }).has(manifest.id)
    ) {
      return { ok: false }
    }
    // The renderer sends no title, text, address, session id or document key.
    // Reject unregistered free-text action/revision fields at this boundary.
    const fields = payload.fields ?? {}
    if (!['view', 'activate', 'open', 'close', 'save', 'copy', 'retry'].includes(fields.action)) return { ok: false }
    let tracker = experience.get(manifest.id)
    if (!tracker) {
      tracker = createPluginExperience({
        settings: createPluginSettingsStore(manifest.id, manifest.settings, { configDir: home }),
        logger: createPluginLogger(manifest.id, undefined, { pluginVersion: manifest.version })
      }, manifest.version)
      experience.set(manifest.id, tracker)
    }
    tracker.track(payload.event, { surface: fields.surface, action: fields.action })
    return { ok: true }
  })
  const loaders = new Map()
  for (const [file, load] of Object.entries(import.meta.glob('../../../../plugins/*/launcher.js'))) {
    const match = /\/([^/]+)\/launcher\.js$/.exec(file)
    if (match) loaders.set(match[1], load)
  }
  const launchers = createPluginLauncherRuntime({
    manifests: officialPluginManifests, loaders, home,
    readDisabled: () => readDisabledPluginIds({ path: statePath, defaultDisabled: officialDefaultDisabledPluginIds }),
    // Native window actions stay on the existing private system socket. Without
    // MICA_SYSTEM_SOCKET the adapter rejects per call: the backend still loads so
    // the plugin can render「当前宿主不支持」itself.
    control: controlPluginLauncher,
    runSession,
    bindSessionList
  })
  const syncLaunchers = () => {
    void launchers.sync().catch((error) => console.error('[plugin-launcher]', error))
  }
  watchFile(statePath, { interval: 400, persistent: false }, syncLaunchers)
  // Manifests declaring `background: true` must start without waiting for a window
  // (and without waiting for the first plugins-state.json change).
  syncLaunchers()
  ipcMain.handle('plugin-host:launcher-request', (_event, payload = {}) =>
    launchers.request(payload.pluginId, payload.action, payload.input)
  )
  ipcMain.handle('plugin-host:launcher-control', (_event, payload = {}) => {
    launchers.manifestOf(payload.pluginId)
    return controlPluginLauncher(payload)
  })
  ipcMain.handle('plugin-host:probe', (_event, payload) => probeRuntime(payload?.address))

  ipcMain.handle('plugin-host:read-data', (_event, payload) => {
    const options = Object.hasOwn(payload ?? {}, 'key') ? { key: payload.key } : {}
    return observePluginOperation({ plugin: isValidPluginId(payload?.pluginId) ? payload.pluginId : 'unknown', pluginVersion: officialPluginManifests.find((item) => item.id === payload?.pluginId)?.version, operation: 'data.read', surface: 'page' },
      () => readPagePluginData(micaHome(), payload?.pluginId, options, payload?.ifVersion))
  })

  ipcMain.handle('plugin-host:data-version', (_event, payload) => {
    const options = Object.hasOwn(payload ?? {}, 'key') ? { key: payload.key } : {}
    return observePluginOperation({ plugin: isValidPluginId(payload?.pluginId) ? payload.pluginId : 'unknown', pluginVersion: officialPluginManifests.find((item) => item.id === payload?.pluginId)?.version, operation: 'data.read', surface: 'page' },
      () => readPluginDataVersion(micaHome(), payload?.pluginId, options))
  })

  // 失败直接抛：`POST /api/invoke` 会把 Error 的 message 变成 `{ ok: false, error }`。
  ipcMain.handle('plugin-host:write-data', (_event, payload) => {
    const options = Object.hasOwn(payload ?? {}, 'expectedVersion')
      ? { expectedVersion: payload.expectedVersion }
      : {}
    if (Object.hasOwn(payload ?? {}, 'key')) options.key = payload.key
    return observePluginOperation({ plugin: isValidPluginId(payload?.pluginId) ? payload.pluginId : 'unknown', pluginVersion: officialPluginManifests.find((item) => item.id === payload?.pluginId)?.version, operation: 'data.write', surface: 'page' },
      () => writePluginData(micaHome(), payload?.pluginId, payload?.value, options))
  })

  /**
   * 运行时自己的远程访问策略。口令会原样回给页面：它要显示「别人该输什么」，而能调到这里
   * 的页面要么在本机、要么已经过了这道口令（远程未过门时 `/api/invoke` 会被 401）。
   */
  ipcMain.handle('plugin-host:access-get', () => describeRemoteAccess())

  ipcMain.handle('plugin-host:access-set', (_event, payload) => {
    const written = applyRemoteAccessPatch(payload)
    return { enabled: written.enabled, password: written.password }
  })

  /**
   * 卡片触发插件动作。
   *
   * 失败把原因回给页面而不是抛异常：卡片上的一行红字比一个没人接的 rejected promise
   * 有用得多。
   */
  ipcMain.handle('plugin-host:run-action', async (_event, payload) => {
    const pluginId = payload?.pluginId
    const action = payload?.action
    if (!isValidPluginId(pluginId))
      return { ok: false, error: '插件 id 非法：只能是小写字母、数字与 . _ -' }
    if (typeof action !== 'string' || !action.trim()) return { ok: false, error: '缺少动作名' }
    try {
      const result = await runPluginAction(
        { id: pluginId, action: action.trim() },
        { cliPath: resolveMicaExecutable() ?? undefined, timeoutMs: ACTION_TIMEOUT_MS }
      )
      return { ok: true, message: result.message, link: result.link }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  })

  ipcMain.handle('plugin-host:read-annotations', (_event, payload) =>
    readAnnotationOptions({ pluginId: payload?.pluginId })
  )

  // 写坏点也不抛：页面上要的是「为什么没改成功」，一个 rejected promise 只会变成
  // 控制台里的一行字。
  ipcMain.handle('plugin-host:write-annotations', (_event, payload) => {
    if (!isValidPluginId(payload?.pluginId))
      return { ok: false, error: '插件 id 非法：只能是小写字母、数字与 . _ -' }
    return replaceAnnotationOptions({ pluginId: payload.pluginId, options: payload?.options })
  })
  return async () => {
    unwatchFile(statePath, syncLaunchers)
    await launchers.close()
  }
}
