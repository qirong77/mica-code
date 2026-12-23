import { describe, expect, it } from 'bun:test'
import { resolveDisplayedEffort } from './ChatView'
import { highlightedModelId, resolveEffortPanel } from './chat-model-identity'

// 状态行显示的档位必须等于这一轮真正会发出去的档位：
// host 每轮用 normalizeModelEffort 收敛，界面不能显示一个不会发送的值。
describe('status line effort display', () => {
  it('keeps the current level when the model declares it', () => {
    expect(resolveDisplayedEffort('high', ['none', 'low', 'high', 'max'], 'high')).toBe('high')
    expect(resolveDisplayedEffort('max', ['none', 'low', 'high', 'max'], 'high')).toBe('max')
  })

  it('shows the model default when the current level is not one of its levels', () => {
    // kimi-k2.6：开关型，只有 none/on；会话留下的 high 会被 host 收敛成 on。
    expect(resolveDisplayedEffort('high', ['none', 'on'], 'on')).toBe('on')
  })

  it('shows a dash when the model has no effort selection at all', () => {
    expect(resolveDisplayedEffort('medium', [], null)).toBe('—')
  })

  it('does not invent a level when the catalog is missing or has no default', () => {
    expect(resolveDisplayedEffort('medium', undefined, 'high')).toBe('medium')
    expect(resolveDisplayedEffort('medium', ['none', 'low'], null)).toBe('—')
  })
})

// 模型面板是两级选择：左列高亮哪一行，右栏就是那个模型的档位；点档位等于把模型与档位
// 一起定下来（`applyEffort` 拿到的 modelId 就是左列那一行）。
describe('model picker effort column', () => {
  const effortsByModel = {
    'us-codexgo/gpt-6-sol': { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    'krill/deepseek-v4': { efforts: ['none', 'on'], defaultEffort: 'on' },
    'local-model': { efforts: [], defaultEffort: null }
  }
  const panelFor = (modelId, effort, selectedModel = 'us-codexgo/gpt-6-sol') =>
    resolveEffortPanel({ modelId, selectedModel, effort, effortsByModel })

  it('shows the highlighted model own levels, not the selected model ones', () => {
    expect(panelFor('krill/deepseek-v4', 'medium')).toEqual({ levels: ['none', 'on'], effort: 'on' })
    expect(panelFor('local-model', 'medium')).toEqual({ levels: [], effort: '—' })
  })

  it('keeps the current level while the highlighted row is the selected model', () => {
    expect(panelFor('us-codexgo/gpt-6-sol', 'high')).toEqual({
      levels: ['low', 'medium', 'high'],
      effort: 'high'
    })
    // 当前档位不属于这个模型时，标它自己的默认档（host 每轮也会收敛成这样）。
    expect(panelFor('us-codexgo/gpt-6-sol', 'on').effort).toBe('medium')
  })

  it('falls back to the first visible row when the highlighted one is filtered out', () => {
    const models = [{ value: 'a' }, { value: 'b' }]
    expect(highlightedModelId(models, 'b')).toBe('b')
    expect(highlightedModelId(models, 'gone')).toBe('a')
    expect(highlightedModelId([], 'b')).toBe('')
  })
})
