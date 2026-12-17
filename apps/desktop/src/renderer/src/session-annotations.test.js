import { describe, expect, it } from 'vitest';
import {
  annotationBadges,
  annotationMenuItems,
  annotationOptionUsage,
  hiddenBadgeCount,
  parseAnnotationAction,
  planAddAnnotationOption,
  planRemoveAnnotationOption,
  toggleTarget,
  visibleBadges
} from './session-annotations'

const providers = [
  {
    pluginId: 'labels',
    name: 'Labels',
    options: [
      { id: 'red', label: '阻塞', color: '#FF3B30' },
      { id: 'blue', label: '参考', color: '#007AFF' },
      { id: 'gray', label: '', color: '#8E8E93' }
    ],
    assignments: { s1: ['red', 'blue'], s2: ['gray'] }
  },
  {
    pluginId: 'empty',
    name: 'Empty',
    options: [],
    assignments: { s1: ['x'] }
  }
]

describe('annotationBadges', () => {
  it('按插件与选项顺序摊平，跳过没有 options 的插件', () => {
    expect(annotationBadges(providers, 's1')).toEqual([
      { key: 'labels:red', label: '阻塞', color: '#FF3B30', providerName: 'Labels' },
      { key: 'labels:blue', label: '参考', color: '#007AFF', providerName: 'Labels' }
    ])
  })

  it('空名字退回 id；没有会话或没有归属时是空数组', () => {
    expect(annotationBadges(providers, 's2')[0]).toMatchObject({
      key: 'labels:gray',
      label: 'gray'
    })
    expect(annotationBadges(providers, 'nope')).toEqual([])
    expect(annotationBadges(providers, null)).toEqual([])
    expect(annotationBadges(undefined, 's1')).toEqual([])
  })

  it('行尾最多显示 2 枚徽标，其余折成计数', () => {
    const many = [
      {
        pluginId: 'p',
        options: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id, color: '#111111' })),
        assignments: { s1: ['a', 'b', 'c', 'd', 'e'] }
      }
    ]
    const badges = annotationBadges(many, 's1')
    expect(visibleBadges(badges)).toHaveLength(2)
    expect(hiddenBadgeCount(badges)).toBe(3)
    expect(hiddenBadgeCount(annotationBadges(providers, 's1'))).toBe(0)
  })
})

describe('annotationMenuItems', () => {
  it('每个提供者一项二级菜单：选项带颜色与是否已挂，最后一项是「添加…」', () => {
    const items = annotationMenuItems(providers, 's1')
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      action: 'annotation-group:labels',
      label: 'Labels',
      icon: 'tags',
      pluginId: 'labels'
    })
    const rows = items[0].submenu
    expect(rows[0]).toEqual({
      action: 'annotation:labels:red',
      label: '阻塞',
      dot: '#FF3B30',
      checked: true,
      pluginId: 'labels',
      optionId: 'red',
      removeLabel: '删除Labels「阻塞」'
    })
    expect(rows[2]).toMatchObject({ label: 'gray', checked: false })
    expect(rows.at(-2)).toBe('separator')
    expect(rows.at(-1)).toEqual({
      action: 'annotation-add:labels',
      label: '添加Labels…',
      add: true,
      pluginId: 'labels'
    })
  })

  it('选项全删光的提供者也保留菜单：只剩「添加…」一行', () => {
    const items = annotationMenuItems(providers, 's1')
    expect(items[1].submenu).toEqual([
      { action: 'annotation-add:empty', label: '添加Empty…', add: true, pluginId: 'empty' }
    ])
  })

  it('草稿（没有 sessionId）没有标记项', () => {
    expect(annotationMenuItems(providers, null)).toEqual([])
  })
})

describe('parseAnnotationAction', () => {
  it('拆出 pluginId 与 optionId，其它动作返回 null', () => {
    expect(parseAnnotationAction('annotation:labels:red')).toEqual({
      pluginId: 'labels',
      optionId: 'red'
    })
    expect(parseAnnotationAction('pin')).toBeNull()
    expect(parseAnnotationAction('annotation:only-plugin')).toBeNull()
    expect(parseAnnotationAction(undefined)).toBeNull()
  })
})

describe('toggleTarget', () => {
  it('已挂上的改成去掉，没挂的改成加上', () => {
    expect(toggleTarget(providers, 's1', { pluginId: 'labels', optionId: 'red' })).toEqual({
      pluginId: 'labels',
      optionId: 'red',
      on: false
    })
    expect(toggleTarget(providers, 's1', { pluginId: 'labels', optionId: 'gray' })).toEqual({
      pluginId: 'labels',
      optionId: 'gray',
      on: true
    })
    expect(toggleTarget(undefined, 's1', { pluginId: 'x', optionId: 'y' })).toEqual({
      pluginId: 'x',
      optionId: 'y',
      on: true
    })
  })
})

describe('标记项的新增与删除', () => {
  const provider = {
    pluginId: 'labels',
    options: [
      { id: 'red', label: '阻塞', color: '#FF3B30' },
      { id: 'blue', label: '参考', color: '#007AFF' }
    ],
    assignments: { s1: ['red'], s2: ['red', 'blue'] }
  }

  it('新增：收拢空白、避开重名、追加在末尾并换一个没用过的颜色', () => {
    const plan = planAddAnnotationOption(provider, '  待  办 ')
    expect(plan.error).toBeUndefined()
    expect(plan.id).toBe('opt-1')
    expect(plan.options).toHaveLength(3)
    expect(plan.options[2]).toEqual({ id: 'opt-1', label: '待 办', color: '#FF9500' })
    expect(planAddAnnotationOption(provider, '  ').error).toBe('名称不能为空')
    expect(planAddAnnotationOption(provider, '阻塞').error).toContain('已经有')
    expect(planAddAnnotationOption(provider, 'BLOCK').options.at(-1).label).toBe('BLOCK')
  })

  it('新增：id 不与已有项冲突，超过上限被拒绝', () => {
    const existing = {
      options: [
        { id: 'opt-1', label: '一', color: '#FF3B30' },
        { id: 'opt-2', label: '二', color: '#FF9500' }
      ]
    }
    expect(planAddAnnotationOption(existing, '三').id).toBe('opt-3')
    const full = {
      options: Array.from({ length: 24 }, (_, index) => ({
        id: `o-${index}`,
        label: `项 ${index}`,
        color: '#FF3B30'
      }))
    }
    expect(planAddAnnotationOption(full, '再来一个').error).toContain('最多 24 个')
  })

  it('删除只去掉那一项；用量统计按会话算', () => {
    expect(planRemoveAnnotationOption(provider, 'red').options.map((option) => option.id)).toEqual([
      'blue'
    ])
    expect(annotationOptionUsage(provider, 'red')).toBe(2)
    expect(annotationOptionUsage(provider, 'blue')).toBe(1)
    expect(annotationOptionUsage(provider, 'gone')).toBe(0)
  })
})
