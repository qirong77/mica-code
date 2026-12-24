import { describe, expect, it } from 'bun:test'
import {
  MAX_RECENT_CWDS,
  cwdMatchRank,
  cwdQueryTokens,
  matchesCwdQuery,
  normalizeCwd,
  rankCwdMatches,
  recentCwdEntries,
  sanitizeRecentCwds,
  splitCwd,
  withRecentCwd
} from './cwd-recents'

describe('normalizeCwd', () => {
  it('trims whitespace and drops trailing separators', () => {
    expect(normalizeCwd('  /Users/qi/project/  ')).toBe('/Users/qi/project')
    expect(normalizeCwd('/Users/qi/project///')).toBe('/Users/qi/project')
  })

  it('keeps the root directory and rejects empty values', () => {
    expect(normalizeCwd('/')).toBe('/')
    expect(normalizeCwd('')).toBe('')
    expect(normalizeCwd(null)).toBe('')
    expect(normalizeCwd(42)).toBe('')
  })
})

describe('sanitizeRecentCwds', () => {
  it('normalizes, dedupes and drops junk while keeping the order', () => {
    expect(sanitizeRecentCwds(['/b/', ' /a ', '/b', '', null, 42])).toEqual(['/b', '/a'])
  })

  it('never returns more than the default cap', () => {
    const many = Array.from({ length: MAX_RECENT_CWDS + 20 }, (_, index) => `/dir-${index}`)
    expect(sanitizeRecentCwds(many)).toHaveLength(MAX_RECENT_CWDS)
    expect(MAX_RECENT_CWDS).toBe(10)
  })

  it('tolerates a missing value', () => {
    expect(sanitizeRecentCwds(undefined)).toEqual([])
    expect(sanitizeRecentCwds('not-a-list')).toEqual([])
  })
})

describe('withRecentCwd', () => {
  it('moves the freshly used path to the front without duplicating it', () => {
    expect(withRecentCwd(['/a', '/b', '/c'], '/b')).toEqual(['/b', '/a', '/c'])
    expect(withRecentCwd(['/a'], '/c/')).toEqual(['/c', '/a'])
  })

  it('drops the oldest entry once past the cap', () => {
    const list = Array.from({ length: MAX_RECENT_CWDS }, (_, index) => `/dir-${index}`)
    const next = withRecentCwd(list, '/fresh')
    expect(next).toHaveLength(MAX_RECENT_CWDS)
    expect(next[0]).toBe('/fresh')
    expect(next).not.toContain(`/dir-${MAX_RECENT_CWDS - 1}`)
  })

  it('ignores an empty path and still trims the existing list', () => {
    expect(withRecentCwd(['/a/'], '')).toEqual(['/a'])
  })
})

describe('recentCwdEntries', () => {
  it('turns the stored paths into picker rows in the same order', () => {
    expect(recentCwdEntries(['/b', '/a'])).toEqual([{ path: '/b' }, { path: '/a' }])
    expect(recentCwdEntries(undefined)).toEqual([])
  })
})

describe('cwdQueryTokens / matchesCwdQuery', () => {
  it('splits on whitespace, lowercases and drops empties', () => {
    expect(cwdQueryTokens('  Mica   DESKTOP ')).toEqual(['mica', 'desktop'])
  })

  it('requires every token to appear somewhere in the path', () => {
    expect(matchesCwdQuery('/Users/qi/mica-code/apps/desktop', ['mica', 'desktop'])).toBe(true)
    expect(matchesCwdQuery('/Users/qi/mica-code', ['mica', 'desktop'])).toBe(false)
    expect(matchesCwdQuery('/anything', [])).toBe(true)
  })
})

describe('splitCwd', () => {
  it('splits the last segment off the path', () => {
    expect(splitCwd('/Users/qi/project')).toEqual({ head: '/Users/qi/', tail: 'project' })
    expect(splitCwd('/')).toEqual({ head: '/', tail: '' })
    expect(splitCwd('project')).toEqual({ head: '', tail: 'project' })
  })
})

describe('cwdMatchRank', () => {
  it('ranks end-segment hits above hits elsewhere in the path', () => {
    expect(cwdMatchRank('/a/apps/desktop', 'desktop')).toBe(0)
    expect(cwdMatchRank('/a/desktop-tools', 'desktop')).toBe(1)
    expect(cwdMatchRank('/a/my-desktop-app', 'desktop')).toBe(2)
    expect(cwdMatchRank('/desktop/a/other', 'desktop')).toBe(3)
  })
})

describe('rankCwdMatches', () => {
  const entries = [
    { path: '/Users/qi/mica-code' },
    { path: '/Users/qi/mica-code/apps/desktop' },
    { path: '/Users/qi/desktop' },
    { path: '/tmp/other' }
  ]

  it('keeps the recency order when the query is empty', () => {
    expect(rankCwdMatches(entries, '').map((entry) => entry.path)).toEqual([
      '/Users/qi/mica-code',
      '/Users/qi/mica-code/apps/desktop',
      '/Users/qi/desktop',
      '/tmp/other'
    ])
  })

  it('filters out non-matching paths and puts the folder name hit first', () => {
    expect(rankCwdMatches(entries, 'desktop').map((entry) => entry.path)).toEqual([
      '/Users/qi/desktop',
      '/Users/qi/mica-code/apps/desktop'
    ])
  })

  it('supports multi-token queries', () => {
    expect(rankCwdMatches(entries, 'mica desktop').map((entry) => entry.path)).toEqual([
      '/Users/qi/mica-code/apps/desktop'
    ])
  })

  it('lets any token claim the end segment', () => {
    // `mica des`：两条都命中（`Desktop` 段里也有 des），但只有 desktop 是项目名直接命中
    const ranked = rankCwdMatches(
      [
        { path: '/Users/qi/Desktop/mica-code/website' },
        { path: '/Users/qi/Desktop/mica-code/apps/desktop' }
      ],
      'mica des'
    )
    expect(ranked.map((entry) => entry.path)).toEqual([
      '/Users/qi/Desktop/mica-code/apps/desktop',
      '/Users/qi/Desktop/mica-code/website'
    ])
  })

  it('prefers the shorter path for the same rank', () => {
    const ranked = rankCwdMatches(
      [{ path: '/deep/nested/desktop' }, { path: '/desktop' }],
      'desktop'
    )
    expect(ranked.map((entry) => entry.path)).toEqual(['/desktop', '/deep/nested/desktop'])
  })

  it('keeps the recency order between equally good hits', () => {
    const ranked = rankCwdMatches([{ path: '/b/desktop' }, { path: '/a/desktop' }], 'desktop')
    expect(ranked.map((entry) => entry.path)).toEqual(['/b/desktop', '/a/desktop'])
  })

  it('is case insensitive', () => {
    expect(rankCwdMatches(entries, 'MICA').map((entry) => entry.path)).toEqual([
      '/Users/qi/mica-code',
      '/Users/qi/mica-code/apps/desktop'
    ])
  })

  it('honours the limit and tolerates junk input', () => {
    expect(rankCwdMatches(entries, 'qi', { limit: 2 })).toHaveLength(2)
    expect(rankCwdMatches(null, 'qi')).toEqual([])
    expect(rankCwdMatches([{}], 'qi')).toEqual([])
  })
})
