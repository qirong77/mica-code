// 会话元数据分别保存 provider 与模型；选择器的 override 已经是完整 id。
// 模型名本身允许包含斜杠，不能根据前缀或后缀猜测供应商。
export function displayedModelId(selectedModel, model, providerId) {
  if (selectedModel) return selectedModel
  if (!model) return ''
  return providerId ? `${providerId}/${model}` : model
}

// 模型浮层里的一行：名字在主行、供应商在副行。id 没有供应商前缀时不编一个出来。
export function modelOptionRows(models) {
  return (models || []).map((item) => {
    const cut = item.id.indexOf('/')
    return {
      value: item.id,
      label: cut >= 0 ? item.id.slice(cut + 1) : item.id,
      detail: cut > 0 ? item.id.slice(0, cut) : ''
    }
  })
}

/**
 * 「模型 + 推理强度」同一个入口上的文案：模型名 + 这一轮真正会发出去的档位。
 *
 * 带上供应商那一截会把档位挤出按钮宽度，供应商留在浮层的副行与悬停提示里；
 * `—` 表示这个模型没有任何档位，不写出来。
 */
export function modelTriggerLabel(modelId, effort) {
  if (!modelId) return ''
  const cut = modelId.indexOf('/')
  const name = cut >= 0 ? modelId.slice(cut + 1) : modelId
  const level = effort && effort !== '—' ? effort : ''
  return [name, level].filter(Boolean).join(' ')
}
