import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ComposerModelPicker } from './ComposerPickers'
import { modelPickerGroups } from './chat-model-identity'

const options = modelPickerGroups([
  { id: 'us-codexgo/gpt-6-sol' },
  { id: 'krill/deepseek-v4' },
  { id: 'us-codexgo/gpt-6-fast' },
  { id: 'local-model' }
])
const source = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')

const render = (props = {}) =>
  renderToStaticMarkup(
    createElement(ComposerModelPicker, {
      catalog: { options, loading: false },
      value: 'us-codexgo/gpt-6-sol',
      open: false,
      onVisibleChange: () => {},
      onSelect: () => {},
      onEscape: () => {},
      ...props
    })
  )

describe('model picker', () => {
  test('触发器只显示完整模型 id，不再用 Arco Cascader', () => {
    const markup = render()
    expect(markup).toContain('composer-picker-trigger')
    expect(markup).toContain('us-codexgo/gpt-6-sol')
    // 面板自己画，不再依赖 Arco 的级联弹层与它那套受控 popup。
    expect(source).not.toContain('arco-cascader')
    expect(markup).not.toContain('arco-cascader')
    expect(options.flatMap((provider) => [provider.label, ...provider.children.map((item) => item.label)])).toEqual([
      'us-codexgo', 'gpt-6-sol', 'gpt-6-fast', 'krill', 'deepseek-v4', '未指定服务商', 'local-model'
    ])
  })

  test('面板是固定宽高的两栏：左列模型、右列推理强度', () => {
    expect(source).toContain('MODEL_PANEL_WIDTH')
    expect(source).toContain('MODEL_PANEL_HEIGHT')
    expect(source).toContain('composer-model-panel-main')
    expect(source).toContain('composer-model-panel-side')
    expect(source).toContain('onSelectEffort')
    // portal 到 body：不受输入条容器夹取，也不会把输入框撑开。
    expect(source).toContain('createPortal')
    expect(source).toContain('document.body')
    expect(source).not.toContain("node.closest('.chat-composer')")
  })

  test('搜索在面板里，键盘可以直接选', () => {
    expect(source).toContain('搜索模型…')
    expect(source).toMatch(/<Input\s+ref=\{searchRef\}/)
    expect(source).toContain('onChange={setQuery}')
    expect(source).toContain('composer-model-panel mica-picker-surface')
    expect(source).not.toMatch(/<(?:input|button)\b/)
    expect(source).toContain('ArrowDown')
    expect(source).toContain("event.key === 'Enter'")
    expect(source).toContain("event.key === 'Escape'")
    expect(source).toContain('CSS.escape')
  })

  test('空目录与加载失败共用同一个占位提示', () => {
    expect(source).toContain("catalog?.loading")
    expect(source).toContain("'正在加载…'")
    expect(source).toContain("'没有匹配的模型'")
    expect(source).toContain("'没有可用模型'")
    expect(source).toContain('composer-picker-empty')
  })

  test('同一触发器里模型和档位分层，辅助名称含完整文本', () => {
    const markup = render({ effort: 'medium' })
    expect(markup).toContain('us-codexgo/gpt-6-sol · medium')
    expect(markup).toContain('composer-model-effort')
    // 模型没有档位（`—`）时不缀假档位。
    expect(render({ effort: '—' })).not.toContain('composer-model-effort')
    expect(render({ effort: null })).not.toContain('composer-model-effort')
    // 推理强度只在面板右栏里改，不再有第二枚选择器。
    expect(source).not.toContain('export function ComposerEffortPicker')
    expect(source).toContain('onSelectEffort')
  })

  test('右栏是左列的下一级：档位跟着高亮那一行换，点档位连模型一起定', () => {
    // 两列共用一份「每个模型自己的档位」目录，右栏不再只认当前模型的档位。
    expect(source).toContain('effortsByModel')
    expect(source).toContain('resolveEffortPanel')
    // 高亮那一行被搜索过滤掉时，右栏与回车跟着屏幕上看得见的第一行走。
    expect(source).toContain('highlightedModelId')
    expect(source).toContain('choose(highlighted)')
    // 悬停在别的模型上点档位：把那个模型 id 一起交给宿主；悬停的就是当前模型时只改档位。
    expect(source).toContain('onSelectEffort?.(level, sideModel === value ? undefined : sideModel)')
  })
})
