import { sessionFilterMode } from './session-filter'
import { DEFAULT_SESSION_SEARCH_SCOPE, sessionSearchScope } from './session-search'

export const SESSION_TREE_UI_STATE_KEY = 'sessionTreeSearch'
export const SESSION_TREE_UI_STATE_VERSION = 2
export const SESSION_TREE_FILTER_PREVIEW_LIMIT = 30

export const DEFAULT_SESSION_TREE_UI_STATE = Object.freeze({
  version: SESSION_TREE_UI_STATE_VERSION,
  query: '',
  // 时间档：浏览侧栏与搜索共用这一档（`SESSION_FILTER_MODES`）。
  filterMode: 'all',
  // 默认展示整个账号的会话树；其他机器创建的会话用来源色区分。用户明确勾选
  // 「仅看本机」后才收窄，避免一个项目只因最近在另一台电脑活动就整组消失。
  localOnly: false,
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
    // v1 默认把「仅看本机」打开；账号切换为完整会话树后这个旧默认会把
    // 另一台电脑的项目整组隐藏。只有升级后由用户主动勾选的 true 才继承。
    localOnly: currentVersion && source.localOnly === true,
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
