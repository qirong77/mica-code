/**
 * 工作区的界面投影（纯逻辑，便于单测）。
 *
 * 事实来源是宿主里的 `$MICA_HOME/workspaces.json`（见 packages/mica-config/workspaces.ts），
 * 这里只做三件界面上的事：按 cwd 找出当前工作区、按搜索词过滤排序、把编辑中的草稿
 * 收成一份可提交的载荷。校验规则（上限、绝对路径、主目录冲突）都在宿主那一侧，界面
 * 只挡住「名字空着 / 一个目录都没有」这种明显不成立的提交，错误文案直接显示宿主回的。
 */

import { cwdQueryTokens, matchesCwdQuery, normalizeCwd, splitCwd } from './cwd-recents'

/** 主目录：会话 cwd 等于它时，这条会话就在这个工作区里（与宿主同一套判定）。 */
export function workspacePrimaryPath(workspace) {
  return normalizeCwd(workspace?.paths?.[0])
}

export function findActiveWorkspace(workspaces, cwd) {
  const target = normalizeCwd(cwd)
  if (!target || !Array.isArray(workspaces)) return null
  return workspaces.find((workspace) => workspacePrimaryPath(workspace) === target) || null
}

/** 目录名与上级路径：工作区列表行与输入条按钮共用这一份拆分。 */
export function workspacePathParts(workspace) {
  const primary = workspacePrimaryPath(workspace)
  return { ...splitCwd(primary), primary }
}

/** 行上那句「/a · /b」；目录多时只列前两个，剩下的折成「+2」。 */
export function workspacePathsSummary(workspace, { max = 2 } = {}) {
  const paths = (workspace?.paths || []).map((path) => normalizeCwd(path)).filter(Boolean)
  if (paths.length === 0) return ''
  const shown = paths.slice(0, Math.max(1, max))
  const rest = paths.length - shown.length
  return rest > 0 ? `${shown.join(' · ')} · +${rest}` : shown.join(' · ')
}

/** 行尾那截次要信息：目录数与有没有默认 prompt。 */
export function workspaceMeta(workspace) {
  const count = (workspace?.paths || []).filter(Boolean).length
  return [count > 1 ? `${count} 个目录` : '', workspace?.prompt?.trim() ? '有默认 prompt' : '']
    .filter(Boolean)
    .join(' · ')
}

function nameRank(name, tokens) {
  let rank = 3
  for (const token of tokens) {
    if (name === token) rank = Math.min(rank, 0)
    else if (name.startsWith(token)) rank = Math.min(rank, 1)
    else if (name.includes(token)) rank = Math.min(rank, 2)
  }
  return rank
}

/**
 * 搜索 + 排序。空查询按最近修改排（刚配好的排在前面）；有查询时先看名字命中的档次，
 * 再看目录里有没有命中的词——「我在找哪个工作区」几乎总是从名字想起的。
 */
export function rankWorkspaceMatches(workspaces, query) {
  const list = Array.isArray(workspaces) ? workspaces : []
  const tokens = cwdQueryTokens(query)
  if (tokens.length === 0) {
    return [...list].sort(
      (a, b) =>
        String(b?.updatedAt || '').localeCompare(String(a?.updatedAt || '')) ||
        String(a?.name || '').localeCompare(String(b?.name || ''))
    )
  }
  const scored = []
  for (const workspace of list) {
    const name = String(workspace?.name || '').toLowerCase()
    const paths = (workspace?.paths || []).map((path) => String(path || '').toLowerCase())
    if (!matchesCwdQuery(name, tokens) && !paths.some((path) => matchesCwdQuery(path, tokens))) {
      continue
    }
    scored.push({ workspace, rank: nameRank(name, tokens) })
  }
  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      String(b.workspace?.updatedAt || '').localeCompare(String(a.workspace?.updatedAt || '')) ||
      String(a.workspace?.name || '').localeCompare(String(b.workspace?.name || ''))
  )
  return scored.map((item) => item.workspace)
}

/** 打开编辑弹窗时的草稿；`workspace` 为空表示新建。 */
export function workspaceDraftFrom(workspace, { fallbackPath = '' } = {}) {
  return {
    id: workspace?.id || '',
    name: workspace?.name || '',
    paths: workspace?.paths?.length
      ? [...workspace.paths]
      : [normalizeCwd(fallbackPath)].filter(Boolean),
    prompt: workspace?.prompt || '',
    // 默认关：工作区的意思是「用我给的 prompt」，不是「读目录里那份规则」。
    readProjectInstructions: workspace?.readProjectInstructions === true
  }
}

/** 提交前的本地检查：只挡明显不成立的，其余交给宿主报错。 */
export function workspaceDraftError(draft) {
  if (!String(draft?.name || '').trim()) return '给这个工作区起个名字'
  const paths = (draft?.paths || []).map((path) => String(path || '').trim()).filter(Boolean)
  if (paths.length === 0) return '至少填写一个目录'
  return ''
}

export function workspacePayload(draft) {
  return {
    ...(draft?.id ? { id: draft.id } : {}),
    name: String(draft?.name || '').trim(),
    paths: (draft?.paths || []).map((path) => String(path || '').trim()).filter(Boolean),
    prompt: String(draft?.prompt || '').trim(),
    readProjectInstructions: draft?.readProjectInstructions === true
  }
}
