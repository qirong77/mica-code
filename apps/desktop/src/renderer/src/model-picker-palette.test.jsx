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

  test('触发器把模型与档位合在一起显示为 `模型_档位`', () => {
    const markup = render({ effort: 'medium' })
    expect(markup).toContain('us-codexgo/gpt-6-sol_medium')
    // 模型没有档位（`—`）时不缀假档位。
    expect(render({ effort: '—' })).not.toContain('_—')
    expect(render({ effort: null })).not.toContain('gpt-6-sol_')
    // 推理强度只在面板右栏里改，不再有第二枚选择器。
    expect(source).not.toContain('export function ComposerEffortPicker')
    expect(source).toContain('onSelectEffort')
  })
})
