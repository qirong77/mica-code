import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 用户此刻还在用的会话：turn lock 的持有进程仍然活着。
 *
 * 首次同步要处理上千个文档，顺序决定「刚写下的东西多久能在另一台电脑看见」。
 * 这里只回答「哪些文档键该排到最前」，不判断归属，也不改变同步范围：
 * 一条会话是否同步、能不能上传，仍由同步引擎和 `originMachineId` 决定。
 */
export function activeSessionKeys(home, { alive = isAlive } = {}) {
  const dir = join(home, 'sessions', '.turn-locks')
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const keys = []
  for (const name of names) {
    if (!name.endsWith('.lock')) continue
    const id = name.slice(0, -'.lock'.length)
    if (!id) continue
    let pid
    try {
      pid = Number(JSON.parse(readFileSync(join(dir, name), 'utf8'))?.pid)
    } catch {
      continue
    }
    if (!Number.isSafeInteger(pid) || pid <= 0 || !alive(pid)) continue
    keys.push(`sessions/${id}.json`)
  }
  // 目录顺序不稳定：排序后同一批活跃会话每轮给出同样的先后，跨机器也一致。
  return keys.sort()
}

/**
 * 最近动过的会话：用户刚打开、刚回复过的那些，文件时间是最接近「正在看」的信号
 * （打开会话本身不写盘，所以它只覆盖「刚聊过」，真正的进行中由 turn lock 兜住）。
 */
export function recentSessionKeys(home, { limit = 20 } = {}) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return []
  const dir = join(home, 'sessions')
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const rows = []
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'index.json' || name === 'session-index.json') continue
    try {
      rows.push([`sessions/${name}`, statSync(join(dir, name)).mtimeMs])
    } catch {
      continue
    }
  }
  return rows
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key]) => key)
}

/** 同步排序用的完整权重：进行中的排最前，其次是最近动过的。 */
export function syncPriorityKeys(home, options = {}) {
  return [...new Set([...activeSessionKeys(home, options), ...recentSessionKeys(home, options)])]
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 别的用户起的进程会回 EPERM：进程在，只是不归我们发信号。
    return error?.code === 'EPERM'
  }
}
