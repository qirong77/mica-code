import { sessionFilterMode } from './session-filter'
import { DEFAULT_SESSION_SEARCH_SCOPE, sessionSearchScope } from './session-search'

export const SESSION_TREE_UI_STATE_KEY = 'sessionTreeSearch'
export const SESSION_TREE_UI_STATE_VERSION = 3
export const SESSION_TREE_FILTER_PREVIEW_LIMIT = 30

export const DEFAULT_SESSION_TREE_UI_STATE = Object.freeze({
  version: SESSION_TREE_UI_STATE_VERSION,
  query: '',
  // 时间档：浏览侧栏与搜索共用这一档（`SESSION_FILTER_MODES`）。
  filterMode: 'all',
  // 默认展示整个账号的会话树；选择具体机器后才收窄。
  machineFilter: 'all',
  // 搜索的匹配范围（标题 / 正文 / 全部），只在有查询串时生效。
  searchScope: DEFAULT_SESSION_SEARCH_SCOPE,
  // 项目（工作目录）筛选：空字符串表示不筛。浏览与搜索共用。
  cwdFilter: '',
  recentLimit: 6,
  filterLimit: SESSION_TREE_FILTER_PREVIEW_LIMIT
})

function positiveLimit(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/**
 * 界面状态文件可能来自旧版本或用户手动编辑：搜索恢复时只接受已知档位和正整数分页，
 * 否则一个坏值就会让侧栏无法渲染。
 */
export function normalizeSessionTreeUiState(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const currentVersion = source.version === SESSION_TREE_UI_STATE_VERSION
  return {
    version: SESSION_TREE_UI_STATE_VERSION,
    query: typeof source.query === 'string' ? source.query : DEFAULT_SESSION_TREE_UI_STATE.query,
    filterMode: sessionFilterMode(source.filterMode).id,
    machineFilter:
      currentVersion && typeof source.machineFilter === 'string' && source.machineFilter.trim()
        ? source.machineFilter.trim()
        : DEFAULT_SESSION_TREE_UI_STATE.machineFilter,
    searchScope: sessionSearchScope(source.searchScope).id,
    cwdFilter: typeof source.cwdFilter === 'string' ? source.cwdFilter : '',
    recentLimit: positiveLimit(source.recentLimit, DEFAULT_SESSION_TREE_UI_STATE.recentLimit),
    filterLimit: positiveLimit(source.filterLimit, DEFAULT_SESSION_TREE_UI_STATE.filterLimit)
  }
}

export function updateSessionTreeUiState(current, patch) {
  const base = normalizeSessionTreeUiState(current)
  const next = typeof patch === 'function' ? patch(base) : patch
  return normalizeSessionTreeUiState({ ...base, ...(next || {}) })
}
