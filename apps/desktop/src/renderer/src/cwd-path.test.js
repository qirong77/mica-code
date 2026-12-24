import { describe, expect, it } from 'bun:test'
import { normalizeCwd, splitCwd } from './cwd-path'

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

describe('splitCwd', () => {
  it('splits the last segment off the path', () => {
    expect(splitCwd('/Users/qi/project')).toEqual({ head: '/Users/qi/', tail: 'project' })
    expect(splitCwd('/')).toEqual({ head: '/', tail: '' })
    expect(splitCwd('project')).toEqual({ head: '', tail: 'project' })
  })
})
