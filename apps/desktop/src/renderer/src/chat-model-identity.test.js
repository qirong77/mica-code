import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { displayedModelId, modelPickerGroups, modelProviderGroups, modelTriggerLabel, sameModelCatalogOptions } from './chat-model-identity'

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

  it('connects the same identity to the status and the merged picker', () => {
    const chat = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
    const picker = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
    expect(chat).toContain('displayedModelId(activeOverrides.model, meta?.model, meta?.providerId)')
    expect(chat).toContain('const activeEffortKey = activeModel')
    expect(picker).toContain('modelTriggerLabel(value)')
    // 模型与推理强度合并在同一枚选择器里：触发器 `模型_档位`，档位在面板右栏改。
    expect(picker).toContain('onSelectEffort')
    expect(chat).not.toContain('openEffortPicker')
  })
})

describe('model picker rows', () => {
  it('keeps the previous catalog array when a refresh returns the same rows', () => {
    const models = [
      { id: 'us-codexgo/gpt-6-sol' },
      { id: 'krill/gpt-6-sol' }
    ]
    const options = modelPickerGroups(models)
    // 刷新回来内容一样：保留旧数组，面板不用按新引用重建整列行。
    expect(sameModelCatalogOptions(options, modelPickerGroups(models))).toBe(true)
    expect(sameModelCatalogOptions(options, options)).toBe(true)
    // 增删一个模型、换名字，或者只是换了顺序，都算变了。
    expect(sameModelCatalogOptions(options, modelPickerGroups([...models, { id: 'krill/extra' }]))).toBe(false)
    expect(sameModelCatalogOptions(options, modelPickerGroups([models[1], models[0]]))).toBe(false)
    const renamed = modelPickerGroups(models)
    renamed[0].children[0] = { ...renamed[0].children[0], label: 'gpt-6-sol-renamed' }
    expect(sameModelCatalogOptions(options, renamed)).toBe(false)
    expect(sameModelCatalogOptions([], modelPickerGroups(models))).toBe(false)
  })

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

  it('keeps the full model id on the model trigger', () => {
    expect(modelTriggerLabel('us-codexgo/gpt-6-sol')).toBe('us-codexgo/gpt-6-sol')
    expect(modelTriggerLabel('local-model')).toBe('local-model')
    expect(modelTriggerLabel('gateway/openai/gpt-6')).toBe('gateway/openai/gpt-6')
    // `—` 是「这个模型没有档位」，不写进按钮
    expect(modelTriggerLabel('')).toBe('')
  })
})
