/**
 * 每个会话一份 `--mcp-config`：把独立插件 MCP 注册成 server。
 *
 * 为什么必须按会话生成：文件名按 owner（会话 id 或工作区页签 id）区分，两个会话同时
 * 启动时不会互相覆盖；内容只含当前会话真正可用的插件 MCP。受控浏览器与终端已经改成
 * 插件工具（走进程环境里的地址与归属），不再出现在这份配置里。
 *
 * 纯 Node 实现（不 import electron），路径与内容都能直接测。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 运行时把自己端口上的地址写进这个变量：插件 MCP 端点按它拼。 */
export const DESKTOP_ORIGIN_ENV = 'MICA_DESKTOP_ORIGIN'

const GENERATED_CONFIG_NAME = /^[0-9a-f]{16}\.json$/
const GENERATED_CONFIG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const GENERATED_CONFIG_KEEP_FILES = 64

/** 一个 owner 一份文件；owner 可能带路径分隔符（页签 id），用哈希保证文件名安全。 */
export function sessionMcpConfigPath(homeDir, owner, separator = '/') {
  const key = String(owner || '').trim()
  if (!homeDir || !key) return ''
  const digest = createHash('sha1').update(key).digest('hex').slice(0, 16)
  return [homeDir, 'desktop', 'mcp', `${digest}.json`].join(separator)
}

/** Remove only this module's hashed config files; unknown files in the directory stay untouched. */
export function cleanupGeneratedMcpConfigs(
  dir,
  {
    preserve = '',
    now = Date.now(),
    maxAgeMs = GENERATED_CONFIG_MAX_AGE_MS,
    keep = GENERATED_CONFIG_KEEP_FILES
  } = {}
) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  const files = entries
    .filter((entry) => entry.isFile() && GENERATED_CONFIG_NAME.test(entry.name))
    .map((entry) => {
      const path = join(dir, entry.name)
      try {
        return { path, mtimeMs: statSync(path).mtimeMs }
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  let removed = 0
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (file.path === preserve) continue
    if (index < keep && now - file.mtimeMs <= maxAgeMs) continue
    try {
      unlinkSync(file.path)
      removed += 1
    } catch {
      // Another host may already have collected it.
    }
  }
  return removed
}

/**
 * 写配置并返回文件路径；没有插件 MCP 或没有 owner 时返回 null（调用方就不加 `--mcp-config`）。
 *
 * 同步写：调用点在 spawn 之前，异步写会让子进程先读到旧文件（端口回退时尤其明显）。
 */
export function writeSessionMcpConfig({
  homeDir,
  owner = '',
  extraServers = {},
  separator = '/'
}) {
  const path = sessionMcpConfigPath(homeDir, owner, separator)
  if (!path) return null
  const servers = { ...extraServers }
  if (Object.keys(servers).length === 0) return null
  try {
    const dir = join(homeDir, 'desktop', 'mcp')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, 'utf8')
    cleanupGeneratedMcpConfigs(dir, { preserve: path })
  } catch {
    return null
  }
  return path
}
