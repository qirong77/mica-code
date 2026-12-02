import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ComposerEffortPicker, ComposerModelPicker } from './ComposerPickers'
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
  open: true,
  onVisibleChange: () => {},
  onSelect: () => {},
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

  test('model and effort are separate picker components', () => {
    const effortMarkup = renderToStaticMarkup(createElement(ComposerEffortPicker, {
      efforts: ['low', 'high', 'max'], value: 'high', open: true,
      onVisibleChange: () => {}, onSelect: () => {}, onEscape: () => {}
    }))
    expect(effortMarkup).toContain('arco-select')
    expect(source).toContain('export function ComposerEffortPicker')
    expect(source).toContain('ariaLabel="推理强度"')
    expect(source).not.toContain('composer-effort-footer')
  })

  test('mounts the popup on the composer so the wide menu can reach left', () => {
    // Arco 把弹层左缘夹在挂载容器里：挂在 260px 的触发器上时，两列菜单只能从触发器左缘
    // 往右长，顶出窗口右边被裁掉；挂在整条输入条（`position: relative`）上才让得开。
    expect(source).toContain("node.closest('.chat-composer')")
    expect(source).not.toContain('horizontalOffset')
  })

  test('supports an empty or failed catalog without a custom picker shell', () => {
    expect(render({ catalog: { options: [], loading: false } })).toContain('arco-cascader')
    expect(render({ catalog: { options: [], loading: false, error: '加载失败' } })).toContain('arco-cascader')
    expect(source).toContain("catalog?.error || (catalog?.loading ? '正在加载…' : empty)")
  })

  test('hands the popup a row count taken from the whole catalog', () => {
    // 弹层高度只跟目录有关：悬停换服务商时高度不变，指针底下那几行就不会跳。
    expect(source).toContain('modelMenuRows(options)')
    expect(source).toContain("'--composer-model-rows': menuRows")
  })
})
