import { describe, expect, it } from 'bun:test'
import {
  isValidSessionId,
  stripSessionFromSort
} from './session-delete'

describe('isValidSessionId', () => {
  it('accepts uuid-ish ids and rejects path escapes / blanks', () => {
    expect(isValidSessionId('0f8a-1b_2C')).toBe(true)
    expect(isValidSessionId('../secrets')).toBe(false)
    expect(isValidSessionId('a/b')).toBe(false)
    expect(isValidSessionId('')).toBe(false)
    expect(isValidSessionId(null)).toBe(false)
  })
})

describe('stripSessionFromSort', () => {
  it('drops the id from every section and keeps the rest', () => {
    const next = stripSessionFromSort(
      { pinned: ['a', 'b'], sessions: ['a'], 'project:g1': ['a', 'c'] },
      'a'
    )
    expect(next).toEqual({ pinned: ['b'], sessions: [], 'project:g1': ['c'] })
  })

  it('tolerates missing or malformed sections', () => {
    expect(stripSessionFromSort(null, 'a')).toEqual({})
    expect(stripSessionFromSort({ pinned: null }, 'a')).toEqual({ pinned: [] })
  })
})
