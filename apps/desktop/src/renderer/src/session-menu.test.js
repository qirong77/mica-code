import { describe, expect, it } from 'bun:test'
import {
  draftMenuItems,
  renameTargetOf,
  sessionMenuItems,
  withExtraMenuItems
} from './session-menu'

describe('sessionMenuItems', () => {
  it('always offers 删除对话 as a danger action', () => {
    const items = sessionMenuItems({ pinned: false, inProject: false })
    expect(items.at(-1)).toEqual(['delete', '删除对话', true])
    expect(items.map((item) => (item === 'separator' ? item : item[0]))).toEqual([
      'pin',
      'detail',
      'fork',
      'share',
      'copy-id',
      'rename',
      'separator',
      'delete'
    ])
  })

  it('reflects the pin state and the project assignment', () => {
    const items = sessionMenuItems({ pinned: true, inProject: true })
    expect(items.map((item) => (item === 'separator' ? item : item[0]))).toEqual([
      'unpin',
      'unassign',
      'detail',
      'fork',
      'share',
      'copy-id',
      'rename',
      'separator',
      'delete'
    ])
    expect(items[0]).toEqual(['unpin', '取消置顶'])
    expect(items[1]).toEqual(['unassign', '移出项目分组'])
  })

  it('offers 查看详情 for the real session', () => {
    const items = sessionMenuItems({ pinned: false, inProject: false })
    expect(items).toContainEqual(['detail', '查看详情'])
  })

  it('offers 分享链接 for the real session', () => {
    const items = sessionMenuItems({ pinned: false, inProject: false })
    expect(items).toContainEqual(['share', '分享链接'])
  })
})

describe('fork menu action', () => {
  it('offers Fork for real sessions, including derived sessions, but not drafts', () => {
    for (const isChild of [false, true]) {
      expect(sessionMenuItems({ pinned: false, inProject: false, isChild })).toContainEqual([
        'fork',
        'Fork'
      ])
    }
    expect(
      draftMenuItems()
        .filter(Array.isArray)
        .map((item) => item[0])
    ).not.toContain('fork')
  })
})

describe('draftMenuItems', () => {
  it('keeps rename and delete only', () => {
    expect(draftMenuItems()).toEqual([
      ['rename', '重命名'],
      'separator',
      ['delete', '删除对话', true]
    ])
  })
})

describe('renameTargetOf', () => {
  it('renames the session row itself', () => {
    expect(renameTargetOf({ session: { id: 's1' } })).toEqual({ kind: 'session', id: 's1' })
  })

  it('renames a draft (new conversation with no session yet)', () => {
    expect(renameTargetOf({ draft: { id: 'draft-1' } })).toEqual({
      kind: 'draft',
      id: 'draft-1'
    })
  })

  it('returns null when neither is present', () => {
    expect(renameTargetOf({})).toBeNull()
    expect(renameTargetOf(undefined)).toBeNull()
  })
})

describe('withExtraMenuItems', () => {
  // 数组项是 [action, label, danger?]；插件项是对象（和会话标记一样带 label）。
  const labels = (items) =>
    items.map((item) => (item === 'separator' ? '---' : Array.isArray(item) ? item[1] : item.label))

  it('puts plugin items right before the danger action, never after it', () => {
    const items = withExtraMenuItems(sessionMenuItems({ pinned: false, inProject: false }), [
      { action: 'session-menu:example-copy:copy', label: '复制会话摘要' }
    ])
    expect(labels(items)).toEqual([
      '置顶',
      '查看详情',
      'Fork',
      '分享链接',
      '复制会话 ID',
      '重命名',
      '---',
      '复制会话摘要',
      '---',
      '删除对话'
    ])
  })

  it('keeps the menu untouched when nothing extra is offered', () => {
    const base = sessionMenuItems({ pinned: false, inProject: false })
    expect(withExtraMenuItems(base, [])).toBe(base)
  })

  it('appends after a trailing separator when there is no danger action', () => {
    const items = withExtraMenuItems([['rename', '重命名'], 'separator'], [['x', '插件动作']])
    expect(labels(items)).toEqual(['重命名', '---', '插件动作'])
  })

  // 会话压缩这类动作是对这条会话本身的操作，比置顶/改名更常点
  it('puts top-positioned plugin items above the built-in ones', () => {
    const items = withExtraMenuItems(sessionMenuItems({ pinned: false, inProject: false }), [
      { action: 'session-menu:session-compact:quick', label: '快速压缩', position: 'top' },
      { action: 'session-menu:session-compact:model', label: '模型压缩', position: 'top' },
      { action: 'session-menu:example-copy:copy', label: '复制会话摘要' }
    ])
    expect(labels(items)).toEqual([
      '快速压缩',
      '模型压缩',
      '---',
      '置顶',
      '查看详情',
      'Fork',
      '分享链接',
      '复制会话 ID',
      '重命名',
      '---',
      '复制会话摘要',
      '---',
      '删除对话'
    ])
  })

  it('moves only the top items when no other plugin item exists', () => {
    const items = withExtraMenuItems(sessionMenuItems({ pinned: false, inProject: false }), [
      { action: 'session-menu:session-compact:quick', label: '快速压缩', position: 'top' }
    ])
    expect(labels(items)).toEqual([
      '快速压缩',
      '---',
      '置顶',
      '查看详情',
      'Fork',
      '分享链接',
      '复制会话 ID',
      '重命名',
      '---',
      '删除对话'
    ])
  })
})

describe('derived session menu', () => {
  it('keeps other actions but removes pinning and moving even for stale assignments', () => {
    const actions = sessionMenuItems({ pinned: true, inProject: true, isChild: true })
      .filter(Array.isArray)
      .map((item) => item[0])
    // 普通嵌套（isChild）：把父子关系挪回顶层只有这一项
    expect(actions).toEqual(['unnest', 'detail', 'fork', 'share', 'copy-id', 'rename', 'delete'])
  })

  it('keeps a subagent relation fixed: no pin, no group move, no unnest', () => {
    const actions = sessionMenuItems({ pinned: true, inProject: true, isSubagent: true })
      .filter(Array.isArray)
      .map((item) => item[0])
    expect(actions).toEqual(['detail', 'fork', 'share', 'copy-id', 'rename', 'delete'])
  })
})
