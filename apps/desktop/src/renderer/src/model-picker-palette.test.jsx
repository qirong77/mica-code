import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ComposerModelPicker } from './ComposerPickers'
import { modelCascaderOptions } from './chat-model-identity'

const options = modelCascaderOptions([
  { id: 'us-codexgo/gpt-6-sol' },
  { id: 'krill/deepseek-v4' },
  { id: 'us-codexgo/gpt-6-fast' },
  { id: 'local-model' }
])
const source = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')

const render = (props = {}) => renderToStaticMarkup(createElement(ComposerModelPicker, {
  catalog: { options, loading: false },
  value: 'us-codexgo/gpt-6-sol',
  efforts: ['low', 'high', 'max'],
  effortValue: 'high',
  open: true,
  onVisibleChange: () => {},
  onSelect: () => {},
  onSelectEffort: () => {},
  onEscape: () => {},
  ...props
}))

describe('model picker', () => {
  test('uses the shared Arco Cascader with provider and model options', () => {
    const markup = render()
    expect(markup).toContain('arco-cascader')
    expect(source).toContain('dropdownMenuClassName="composer-model-menu"')
    expect(source).toContain('expandTrigger="hover"')
    // 必须是级联面板：`select` 会把两列压成一列「服务商 / 模型」
    expect(source).toContain('showSearch={{ panelMode: \'cascader\' }}')
    expect(options.flatMap((provider) => [provider.label, ...provider.children.map((item) => item.label)])).toEqual([
      'us-codexgo', 'gpt-6-sol', 'gpt-6-fast', 'krill', 'deepseek-v4', '未指定服务商', 'local-model'
    ])
  })

  test('keeps the model effort control in the same Cascader popup', () => {
    expect(source).toContain('className="composer-effort-footer"')
    expect(source).toContain('ariaLabel={`推理强度 · ${value}`}')
    expect(source).toContain('onSelectEffort')
  })

  test('supports an empty or failed catalog without a custom picker shell', () => {
    expect(render({ catalog: { options: [], loading: false } })).toContain('arco-cascader')
    expect(render({ catalog: { options: [], loading: false, error: '加载失败' } })).toContain('arco-cascader')
    expect(source).toContain("catalog?.error || (catalog?.loading ? '正在加载…' : empty)")
  })
})
