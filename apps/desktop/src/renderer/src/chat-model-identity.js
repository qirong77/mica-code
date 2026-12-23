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
 * 模型面板的两级目录：服务商 → 模型。面板左列就按这份分组渲染，搜索只在组内过滤。
 * 保留完整模型 id（`value`），选择器的 override 送出去的就是它。
 */
export function modelPickerGroups(models) {
  return modelProviderGroups(models).map((group) => ({
    value: `provider:${group.value}`,
    label: group.label,
    children: group.models
  }))
}

/**
 * 两份目录是不是同一份（服务商与模型 id / 名都没变）。
 *
 * 选择器每次展开都会在后台刷新一次目录；结果没变时保留旧数组，面板不会因为
 * `options` 换了引用而重建整列行。
 */
export function sameModelCatalogOptions(previous, next) {
  if (previous === next) return true
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    const left = previous[index]
    const right = next[index]
    if (left?.value !== right?.value || left?.label !== right?.label) return false
    const leftChildren = Array.isArray(left?.children) ? left.children : []
    const rightChildren = Array.isArray(right?.children) ? right.children : []
    if (leftChildren.length !== rightChildren.length) return false
    for (let child = 0; child < rightChildren.length; child += 1) {
      if (
        leftChildren[child]?.value !== rightChildren[child]?.value ||
        leftChildren[child]?.label !== rightChildren[child]?.label
      )
        return false
    }
  }
  return true
}

/**
 * 模型选择器的触发器文案：只展示完整模型 id。推理强度在同一个面板的右栏显示。
 *
 * `modelId` 已经是带服务商的完整 id（例如 `us-codexgo/gpt-6-sol`），直接展示它，
 * 不要再按斜杠拆分：模型名本身也允许包含斜杠。
 */
export function modelTriggerLabel(modelId) {
  if (!modelId) return ''
  return modelId
}

/**
 * 状态行与模型面板右栏显示哪个档位：只显示「这一轮真正会发出去」的那一档。
 *
 * - 拿不到模型档位（模型列表还没加载/模型不在列表里）：照原样显示，不猜；
 * - 模型声明了没有任何档位：发不出推理参数，显示 `—`；
 * - 当前档位不属于这个模型：host 每轮会收敛到模型自己的默认档位，这里提前显示同一结果。
 *
 * 面板右栏的「悬停模型 → 显示它的档位」也走这一份判定，两处不能各写一套。
 */
export function resolveDisplayedEffort(effort, levels, defaultEffort) {
  if (!Array.isArray(levels)) return effort || '—'
  if (levels.length === 0) return '—'
  if (levels.includes(effort)) return effort
  return defaultEffort && levels.includes(defaultEffort) ? defaultEffort : '—'
}

/**
 * 模型面板左列该高亮哪一行：`activeId` 可能被搜索过滤掉了（打完搜索词，原来那一行
 * 已经不在列表里），这时高亮落在第一行——右栏与回车选中的都必须是屏幕上看得见的那一行。
 */
export function highlightedModelId(models, activeId) {
  if (!models?.length) return ''
  return models.some((model) => model.value === activeId) ? activeId : models[0].value
}

/**
 * 面板右栏（推理强度）该显示哪个模型的档位、哪一档被选中。
 *
 * 两列是二级关系：左列高亮哪个模型，右栏就是那个模型**自己声明**的档位。高亮的还是
 * 正在使用的模型时，选中态就是当前档位；悬停到别的模型上时，标的是「换过去之后实际
 * 会发出去」的那一档（它自己的默认档位，与状态行同一份判定），点它等于只换模型。
 */
export function resolveEffortPanel({ modelId, selectedModel, effort, effortsByModel }) {
  const info = effortsByModel?.[modelId]
  const levels = info?.efforts ?? []
  return {
    levels,
    effort: resolveDisplayedEffort(
      modelId === selectedModel ? effort : null,
      levels,
      info?.defaultEffort ?? null
    )
  }
}
