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
      machineFilter: 'machine-b',
      searchScope: 'content',
      cwdFilter: '/work/mica',
      recentLimit: 16,
      filterLimit: 60
    })

    expect(state).toEqual({
      version: 3,
      query: '编辑器',
      filterMode: '30d',
      machineFilter: 'machine-b',
      searchScope: 'content',
      cwdFilter: '/work/mica',
      recentLimit: 16,
      filterLimit: 60
    })
  })

  it('默认展示所有机器，只恢复当前版本里明确选择的机器', () => {
    expect(DEFAULT_SESSION_TREE_UI_STATE.machineFilter).toBe('all')
    expect(normalizeSessionTreeUiState({}).machineFilter).toBe('all')
    expect(normalizeSessionTreeUiState({ machineFilter: 42 }).machineFilter).toBe('all')
    expect(normalizeSessionTreeUiState({ version: 2, machineFilter: 'machine-b' }).machineFilter).toBe('all')
    expect(
      normalizeSessionTreeUiState({ version: 3, machineFilter: 'machine-b' }).machineFilter
    ).toBe('machine-b')
  })

  it('supports functional updates without dropping another persisted field', () => {
    const state = updateSessionTreeUiState(
      { ...DEFAULT_SESSION_TREE_UI_STATE, query: 'mica', filterMode: '7d' },
      (current) => ({ filterLimit: current.filterLimit + 30 })
    )

    expect(state).toMatchObject({ query: 'mica', filterMode: '7d', filterLimit: 60 })
  })
})
