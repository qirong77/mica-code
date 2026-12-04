/**
 * 桌面端的模型目录与角色清单。
 *
 * 两者都通过本机 `mica` CLI 的子进程完成，不把 CLI 运行时拖进 Electron 主进程；
 * 模型目录按当前配置文档内容 + TTL 缓存，并发调用共用一次请求。
 */
import { spawn } from 'child_process'
import { readdirSync, readFileSync } from 'fs'
import { basename, join } from 'path'
import { sessionServiceChildEnv } from '@packages/mica-config/sessionServiceConfig.js'
import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js'
import { resolveMicaExecutable } from './mica-cli'
import { getShellEnvSnapshot } from './shell-env'
import { resolveMicaHome } from '@packages/mica-config/brand.js'
import {
  protocolForModelId,
  protocolForProviderId,
  readMicaConfig
} from './chat-session-read'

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

function runModelsCommand(mica, args) {
  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(mica, args, {
        env: micaCliEnv(),
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      resolvePromise({ ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, 10000)
    timer.unref?.()
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ ok: false, error: error instanceof Error ? error.message : String(error) })
    })
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      if (exitCode !== 0) {
        resolvePromise({
          ok: false,
          error: stderr.trim() || `mica models 退出（code ${exitCode}）`
        })
        return
      }
      resolvePromise({ ok: true, stdout })
    })
  })
}

/**
 * 模型目录的缓存。
 *
 * `chat:models` 每次都要起一个 `mica models --json` 进程（本机实测 0.2s，机器一忙
 * 就到 2–4s，日志里 `slow` 记录多的就是它），而它会话切换、打开模型选择器、判定档位
 * 都会调一次。目录本身只在配置变化时变，所以按「配置文件 mtime + TTL」缓存，并发
 * 调用共用一次请求。
 */
const MODELS_CACHE_TTL_MS = 10 * 60_000
let modelsCache = { key: null, at: 0, value: null }
let modelsInflight = null

function modelsCacheKey() {
  return JSON.stringify(readMicaConfig())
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
  if (modelsInflight && modelsInflight.key === key) return modelsInflight.promise
  const promise = loadModels()
    .then((value) => {
      // 失败不进缓存：下一次调用应该重新试，而不是把错误记十分钟。
      if (value?.ok) modelsCache = { key, at: Date.now(), value }
      return value
    })
    .finally(() => {
      if (modelsInflight?.promise === promise) modelsInflight = null
    })
  modelsInflight = { key, promise }
  return promise
}

async function loadModels() {
  const mica = resolveMicaExecutable()
  if (!mica) return { ok: false, error: '未找到 mica CLI，请先安装并确保 ~/.local/bin/mica 可用' }
  const { provider } = readMicaConfig()
  const buildResult = (entries) => ({
    ok: true,
    models: entries.map((entry) => ({
      id: entry.id,
      protocol: protocolForModelId(entry.id),
      efforts: Array.isArray(entry.efforts) ? entry.efforts : [],
      // 模型自己声明的默认档位：渲染层按它收敛展示，与 host 每轮实际发送的档位一致。
      defaultEffort: typeof entry.defaultEffort === 'string' ? entry.defaultEffort : null
    })),
    currentProtocol: protocolForProviderId(provider)
  })

  const result = await runModelsCommand(mica, ['models', '--json'])
  if (!result.ok) return { ok: false, error: result.error }
  try {
    const parsed = JSON.parse(result.stdout.trim())
    if (Array.isArray(parsed)) return buildResult(parsed)
  } catch {
    // 落到下面的统一错误
  }
  return { ok: false, error: 'mica models --json 输出不是模型列表' }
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
  const disabledPlugins = readDisabledPluginIds({ path: join(resolveMicaHome(), 'plugins-state.json') })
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
