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

/**
 * 「模型 + 推理强度」同一个入口上的文案：模型名 + 这一轮真正会发出去的档位。
 *
 * 带上服务商那一截会把档位挤出按钮宽度，服务商留在浮层的第一层与悬停提示里；
 * `—` 表示这个模型没有任何档位，不写出来。
 */
export function modelTriggerLabel(modelId, effort) {
  if (!modelId) return ''
  const cut = modelId.indexOf('/')
  const name = cut >= 0 ? modelId.slice(cut + 1) : modelId
  const level = effort && effort !== '—' ? effort : ''
  return [name, level].filter(Boolean).join(' ')
}
