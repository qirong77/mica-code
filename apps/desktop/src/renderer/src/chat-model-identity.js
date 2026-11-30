// 会话元数据分别保存 provider 与模型；选择器的 override 已经是完整 id。
// 模型名本身允许包含斜杠，不能根据前缀或后缀猜测供应商。
export function displayedModelId(selectedModel, model, providerId) {
  if (selectedModel) return selectedModel
  if (!model) return ''
  return providerId ? `${providerId}/${model}` : model
}

// 目录按 id 中的服务商分组，保留原顺序与完整模型 id。无前缀的模型单独一组。
export function modelProviderGroups(models) {
  const groups = new Map()
  for (const item of models || []) {
    const cut = item.id.indexOf('/')
    const value = cut > 0 ? item.id.slice(0, cut) : ''
    if (!groups.has(value)) {
      groups.set(value, { value, label: value || '未指定服务商', models: [] })
    }
    groups.get(value).models.push({
      value: item.id,
      label: cut > 0 ? item.id.slice(cut + 1) : item.id
    })
  }
  return [...groups.values()]
}

export function modelCascaderOptions(models) {
  return modelProviderGroups(models).map((group) => ({
    value: `provider:${group.value}`,
    label: group.label,
    children: group.models
  }))
}

export function modelSelectionPath(options, modelId) {
  const provider = options.find((item) => item.children.some((child) => child.value === modelId))
  return provider ? [provider.value, modelId] : []
}

// 级联弹层里两列一律按「目录里最长的一列」排行数（左列服务商、右列该服务商的模型）。
// 按当前悬停的那一家排行数的话，高度会在 30px 与上限之间伸缩：弹层贴着输入条向上长，
// 指针底下那几行就跟着上下跳，指针被让到面板外面还会触发 leave，面板自己关掉。
export function modelMenuRows(options, limit = 8) {
  const longest = (options || []).reduce((max, item) => Math.max(max, item.children?.length ?? 0), 0)
  return Math.min(Math.max((options || []).length, longest, 1), limit)
}

/**
 * 「服务商 / 模型 + 推理强度」同一个入口上的文案：完整模型 id + 这一轮真正会发出去的档位。
 *
 * `modelId` 已经是带服务商的完整 id（例如 `us-codexgo/gpt-6-sol`），直接展示它，
 * 不要再按斜杠拆分：模型名本身也允许包含斜杠。`—` 表示这个模型没有任何档位，不写出来。
 */
export function modelTriggerLabel(modelId, effort) {
  if (!modelId) return ''
  const level = effort && effort !== '—' ? effort : ''
  return [modelId, level].filter(Boolean).join(' ')
}
