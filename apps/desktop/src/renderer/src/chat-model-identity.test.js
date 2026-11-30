import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { displayedModelId, modelCascaderOptions, modelMenuRows, modelProviderGroups, modelSelectionPath, modelTriggerLabel } from './chat-model-identity'

describe('status line model identity', () => {
  it('shows the provider and model for new and restored sessions', () => {
    expect(displayedModelId(undefined, 'gpt-6-sol', 'us-codexgo')).toBe('us-codexgo/gpt-6-sol')
  })

  it('keeps the selected full id instead of the session provider', () => {
    expect(displayedModelId('krill/gpt-6-sol', 'gpt-6-sol', 'us-codexgo')).toBe('krill/gpt-6-sol')
  })

  it('preserves slashes in model names, even a model starting with the provider name', () => {
    expect(displayedModelId(undefined, 'openai/gpt-6', 'gateway')).toBe('gateway/openai/gpt-6')
    expect(displayedModelId(undefined, 'gateway/gpt-6', 'gateway')).toBe('gateway/gateway/gpt-6')
  })

  it('does not invent missing metadata', () => {
    expect(displayedModelId(undefined, 'gpt-6', undefined)).toBe('gpt-6')
    expect(displayedModelId(undefined, undefined, 'gateway')).toBe('')
  })

  it('connects the same identity to the status, the picker rows and the effort row', () => {
    const chat = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
    const picker = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
    expect(chat).toContain('displayedModelId(activeOverrides.model, meta?.model, meta?.providerId)')
    expect(chat).toContain('const activeEffortKey = activeModel')
    expect(picker).toContain('modelTriggerLabel(value, effortValue)')
    expect(picker).toContain('efforts.map')
    // 档位不再是第二个入口：它的选项只在模型浮层底部那一行里出现。
    expect(chat).not.toContain("openPicker('variant')")
  })
})

describe('model picker rows', () => {
  it('groups models by provider while keeping provider-less models separate', () => {
    expect(modelProviderGroups([
      { id: 'us-codexgo/gpt-6-sol' },
      { id: 'gateway/openai/gpt-6' },
      { id: 'us-codexgo/gpt-6-fast' },
      { id: 'gateway/gpt-6-fast' },
      { id: 'local-model' }
    ])).toEqual([
      {
        value: 'us-codexgo',
        label: 'us-codexgo',
        models: [
          { value: 'us-codexgo/gpt-6-sol', label: 'gpt-6-sol' },
          { value: 'us-codexgo/gpt-6-fast', label: 'gpt-6-fast' }
        ]
      },
      {
        value: 'gateway',
        label: 'gateway',
        models: [
          { value: 'gateway/openai/gpt-6', label: 'openai/gpt-6' },
          { value: 'gateway/gpt-6-fast', label: 'gpt-6-fast' }
        ]
      },
      { value: '', label: '未指定服务商', models: [{ value: 'local-model', label: 'local-model' }] }
    ])
  })

  it('puts the provider, model name and effort that will be sent on the trigger', () => {
    expect(modelTriggerLabel('us-codexgo/gpt-6-sol', 'max')).toBe('us-codexgo/gpt-6-sol max')
    expect(modelTriggerLabel('local-model', null)).toBe('local-model')
    expect(modelTriggerLabel('gateway/openai/gpt-6', null)).toBe('gateway/openai/gpt-6')
    // `—` 是「这个模型没有档位」，不写进按钮
    expect(modelTriggerLabel('us-codexgo/gpt-6-sol', '—')).toBe('us-codexgo/gpt-6-sol')
    expect(modelTriggerLabel('', 'high')).toBe('')
  })
  it('builds a Cascader path without guessing from the model id', () => {
    const options = modelCascaderOptions([
      { id: 'gateway/openai/gpt-6' },
      { id: 'gateway/gpt-6-fast' },
      { id: 'local-model' }
    ])
    expect(modelSelectionPath(options, 'gateway/openai/gpt-6')).toEqual([
      'provider:gateway', 'gateway/openai/gpt-6'
    ])
    expect(modelSelectionPath(options, 'local-model')).toEqual([
      'provider:', 'local-model'
    ])
  })

  it('sizes the popup rows by the longest column of the whole catalog', () => {
    const options = modelCascaderOptions([
      { id: 'deepseek/gpt-a' },
      { id: 'deepseek/gpt-b' },
      { id: 'krill/gpt-c' }
    ])
    // 左列两家、右列最多两家：按最长的一列排两行，悬停换服务商时不再变。
    expect(modelMenuRows(options)).toBe(2)
    // 上限 8 行（240px）：服务商的模型再多也是同一个高度，多出来的滚动看。
    expect(modelMenuRows(modelCascaderOptions(
      Array.from({ length: 20 }, (_, index) => ({ id: `deepseek/gpt-${index}` }))
    ))).toBe(8)
    expect(modelMenuRows([])).toBe(1)
  })

})
