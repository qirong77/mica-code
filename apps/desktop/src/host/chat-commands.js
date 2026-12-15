/**
 * 桌面端的模型目录与角色清单。
 *
 * 角色清单只读本机索引；模型目录直接读已经加载到 Desktop runtime 的配置，
 * 不要为一次只读查询再启动一个 `mica` CLI。CLI 启动还会重新装载 Session
 * Service 配置，云模式下尤其容易把一个本应是内存读取的请求拖到秒级。
 */
import { readdirSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import {
  ensureModelRule,
  getModelEffortOptions,
  getModelRule,
  isProviderEnabled,
  isProviderProtocol,
  micaConfig
} from '@packages/mica-config/index.js'
import setupModelEffortContext from '@packages/mica-builtin-commands/startup/model-effort-context/index.js'
import { sessionServiceChildEnv } from '@packages/mica-config/sessionServiceConfig.js'
import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js'
import { officialDefaultDisabledPluginIds } from '@packages/mica-official-plugins/manifests.js'
import { getShellEnvSnapshot } from './shell-env'
import { resolveMicaHome } from '@packages/mica-config/brand.js'

// Merge the login-shell environment captured at startup (e.g. exports from
// ~/.zshrc) into a spawned mica process. Falls back to the inherited env
// while the capture is still pending or unavailable.
export function mergeShellEnv(env) {
  const shellEnv = getShellEnvSnapshot()
  return shellEnv ? { ...env, ...shellEnv } : { ...env }
}

/** Short-lived commands and resident hosts must use the same store as Desktop. */
export function micaCliEnv() {
  return {
    ...mergeShellEnv(process.env),
    // Keep plugin-selected connections discoverable by the child, while
    // carrying an explicit expected target to prevent a late settings change.
    ...sessionServiceChildEnv()
  }
}

/**
 * 模型目录的缓存。
 *
 * 目录本身只在配置变化时变。旧实现每次冷缓存都起 `mica models --json`，
 * 让 CLI 重新装载配置和模型元数据；这里改成直接复用常驻 Desktop runtime 的
 * 配置快照。模型规则仍在后台尽力补齐，首屏先用随包种子 / provider 声明的同步信息，
 * 不让一个私有模型或 models.dev 网络请求挡住选择器。
 */
const MODELS_CACHE_TTL_MS = 10 * 60_000
/**
 * 首次打开选择器时，模型元数据可能只有随包种子：不在种子里的模型要等
 * models.dev 解析完才有无档位。等一小会儿让首屏完整，但绝不让网络拖住界面。
 */
const MODEL_HYDRATION_WAIT_MS = 400
let modelsCache = { key: null, at: 0, value: null }
let modelsHydration = null
let modelEffortContextReady = false

function modelsCacheKey() {
  const config = micaConfig.get()
  return JSON.stringify({
    providers: config.providers,
    defaultModel: config.defaultModel || null,
    provider: config.provider || '',
    model: config.model || ''
  })
}

export async function listModels() {
  const key = modelsCacheKey()
  if (
    modelsCache.key === key &&
    modelsCache.value &&
    Date.now() - modelsCache.at < MODELS_CACHE_TTL_MS
  ) {
    return modelsCache.value
  }
  let value = loadModels()
  // A malformed/temporarily unavailable config must not be remembered for ten
  // minutes; the next picker open should be able to recover immediately.
  if (value.result?.ok) {
    const hydration = scheduleModelHydration(key, value.entries)
    if (hydration && value.entries.some((entry) => entry.efforts.length === 0)) {
      await Promise.race([hydration, new Promise((resolve) => setTimeout(resolve, MODEL_HYDRATION_WAIT_MS))])
      const refreshed = loadModels()
      if (refreshed.result?.ok) value = refreshed
    }
    if (value.result?.ok) modelsCache = { key, at: Date.now(), value: value.result }
  }
  return value.result
}

function ensureModelEffortContext() {
  if (modelEffortContextReady) return
  // Desktop and the resident app-server are separate processes. The CLI used to
  // install this resolver for every `models --json` invocation; install it once in
  // the already-running Desktop runtime instead.
  setupModelEffortContext()
  modelEffortContextReady = true
}

function runtimeModelEntries(config) {
  const entries = []
  const seen = new Set()
  for (const provider of config.providers || []) {
    if (!isProviderEnabled(provider)) continue
    const models = [...(provider.models || [])]
    if (provider.id === config.provider && config.model && !models.includes(config.model)) {
      models.push(config.model)
    }
    for (const model of models) {
      if (typeof model !== 'string' || !model.trim()) continue
      const id = `${provider.id}/${model}`
      if (seen.has(id)) continue
      seen.add(id)
      entries.push({ id, model, provider })
    }
  }
  return entries
}

function buildModelResult(config, entries) {
  const activeProvider = config.providers?.find((item) => item.id === config.provider)
  return {
    ok: true,
    models: entries.map((entry) => ({
      id: entry.id,
      protocol: entry.provider.protocol,
      efforts: Array.isArray(entry.efforts) ? entry.efforts : [],
      // 模型自己声明的默认档位：渲染层按它收敛展示，与 host 每轮实际发送的档位一致。
      defaultEffort: typeof entry.defaultEffort === 'string' ? entry.defaultEffort : null
    })),
    currentProtocol: activeProvider?.protocol || null
  }
}

function loadModels() {
  try {
    ensureModelEffortContext()
    const config = micaConfig.get()
    const entries = runtimeModelEntries(config)
    const described = entries.map((entry) => {
      const protocol = isProviderProtocol(entry.provider.protocol) ? entry.provider.protocol : undefined
      const efforts = getModelEffortOptions(entry.model, protocol, entry.provider)
      const rule = getModelRule(entry.model, entry.provider)
      return {
        ...entry,
        efforts,
        defaultEffort: efforts.length > 0 ? rule.defaultEffort ?? null : null
      }
    })
    return { result: buildModelResult(config, described), entries: described }
  } catch (error) {
    return {
      result: { ok: false, error: error instanceof Error ? error.message : String(error) },
      entries: []
    }
  }
}

function scheduleModelHydration(key, entries) {
  if (!entries.length) return undefined
  if (modelsHydration && modelsHydration.key === key) return modelsHydration.promise
  const promise = Promise.all(
    entries.map((entry) =>
      // Hydration is a refinement only. The synchronous result above is already
      // usable, so a private model missing from models.dev must never hold up UI.
      ensureModelRule(entry.model, undefined, entry.provider).catch(() => undefined)
    )
  ).then(() => {
    if (modelsHydration?.promise !== promise) return
    // A disk cache may contain metadata that the bundled seed did not. Make the
    // next request publish that refined view, but do not disturb the one already
    // rendered by the current picker.
    if (modelsCache.key === key) modelsCache.at = 0
  }).finally(() => {
    if (modelsHydration?.promise === promise) modelsHydration = null
  })
  modelsHydration = { key, promise }
  return promise
}

export function listRoles() {
  const names = new Set()
  const pluginRoles = new Map()
  try {
    for (const name of readdirSync(join(resolveMicaHome(), 'role'))) {
      if (!name.endsWith('.md')) continue
      const role = basename(name, '.md')
      if (role) names.add(role)
    }
  } catch {
    // 没有 `role/` 目录是正常的：角色也可以完全由插件提供。
  }
  // 插件自带的角色（`$MICA_HOME/plugin-roles/<pluginId>.json`）：输入框的箭头要能切到它们，
  // 而读索引不需要为了一个名字去启动会话进程。同名时磁盘角色优先（与 `listAgentRoles` 一致）。
  // 停用的插件按 `plugins-state.json` 过滤：索引要等某个宿主对齐时才清，而角色箭头是
  // 「插件已经关掉了却还能切到它」的最后一条残留。
  const disabledPlugins = readDisabledPluginIds({
    path: join(resolveMicaHome(), 'plugins-state.json'),
    defaultDisabled: officialDefaultDisabledPluginIds
  })
  try {
    for (const file of readdirSync(join(resolveMicaHome(), 'plugin-roles'))) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue
      let parsed = null
      try {
        parsed = JSON.parse(readFileSync(join(resolveMicaHome(), 'plugin-roles', file), 'utf-8'))
      } catch {
        continue
      }
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.roles)) continue
      if (typeof parsed.pluginId === 'string' && disabledPlugins.has(parsed.pluginId)) continue
      for (const entry of parsed.roles) {
        const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
        if (name && !names.has(name)) {
          names.add(name)
          pluginRoles.set(name, {
            tag: 'plugin',
            ...(typeof parsed.pluginId === 'string' && parsed.pluginId.trim()
              ? { pluginId: parsed.pluginId.trim() }
              : {})
          })
        }
      }
    }
  } catch {
    // 没有插件角色就是没有
  }
  return {
    ok: true,
    roles: [...names]
      .sort()
      .map((name) => ({ name, ...(pluginRoles.get(name) || {}) }))
  }
}
