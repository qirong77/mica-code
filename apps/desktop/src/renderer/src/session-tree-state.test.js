import { describe, expect, it } from 'bun:test'
import {
  DEFAULT_SESSION_TREE_UI_STATE,
  normalizeSessionTreeUiState,
  updateSessionTreeUiState
} from './session-tree-state'

describe('session tree ui state', () => {
  it('uses stable defaults for missing or invalid persisted values', () => {
    expect(normalizeSessionTreeUiState(null)).toEqual(DEFAULT_SESSION_TREE_UI_STATE)
    expect(
      normalizeSessionTreeUiState({
        query: 42,
        filterMode: 'unknown',
        searchScope: 'unknown',
        cwdFilter: 42,
        recentLimit: -1,
        filterLimit: 'not-a-number'
      })
    ).toEqual(DEFAULT_SESSION_TREE_UI_STATE)
  })

  it('keeps the user search and filter choices across updates', () => {
    const state = updateSessionTreeUiState(DEFAULT_SESSION_TREE_UI_STATE, {
      query: '编辑器',
      filterMode: '30d',
      localOnly: false,
      searchScope: 'content',
      cwdFilter: '/work/mica',
      recentLimit: 16,
      filterLimit: 60
    })

    expect(state).toEqual({
      version: 2,
      query: '编辑器',
      filterMode: '30d',
      localOnly: false,
      searchScope: 'content',
      cwdFilter: '/work/mica',
      recentLimit: 16,
      filterLimit: 60
    })
  })

  it('默认展示所有机器，旧版默认值不继承，新版明确勾选才只看本机', () => {
    expect(DEFAULT_SESSION_TREE_UI_STATE.localOnly).toBe(false)
    expect(normalizeSessionTreeUiState({}).localOnly).toBe(false)
    expect(normalizeSessionTreeUiState({ localOnly: 'no' }).localOnly).toBe(false)
    expect(normalizeSessionTreeUiState({ localOnly: true }).localOnly).toBe(false)
    expect(normalizeSessionTreeUiState({ version: 2, localOnly: true }).localOnly).toBe(true)
    expect(normalizeSessionTreeUiState({ version: 2, localOnly: false }).localOnly).toBe(false)
  })

  it('supports functional updates without dropping another persisted field', () => {
    const state = updateSessionTreeUiState(
      { ...DEFAULT_SESSION_TREE_UI_STATE, query: 'mica', filterMode: '7d' },
      (current) => ({ filterLimit: current.filterLimit + 30 })
    )

    expect(state).toMatchObject({ query: 'mica', filterMode: '7d', filterLimit: 60 })
  })
})
