import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ModelPickerPalette } from './ChatView'
import { modelProviderGroups } from './chat-model-identity'

const providers = modelProviderGroups([
  { id: 'us-codexgo/gpt-6-sol' },
  { id: 'krill/deepseek-v4' },
  { id: 'us-codexgo/gpt-6-fast' },
  { id: 'local-model' }
])

const render = (props = {}) =>
  renderToStaticMarkup(
    createElement(ModelPickerPalette, {
      title: '选择模型',
      options: providers,
      selectedValue: 'us-codexgo/gpt-6-sol',
      efforts: ['low', 'high', 'max'],
      effortValue: 'high',
      loading: false,
      error: '',
      onSelect: () => {},
      onSelectEffort: () => {},
      onProviderChange: () => {},
      onClose: () => {},
      ...props
    })
  )

const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
const popover = readFileSync(new URL('./Popover.jsx', import.meta.url), 'utf8')
const styleOf = (selector) => css.match(new RegExp(`${selector}\\s*\\{([^}]+)\\}`))?.[1] || ''

describe('model palette', () => {
  test('shows providers first, with model counts and a second-level chevron', () => {
    const markup = render()
    expect(markup).toContain('aria-label="选择服务商"')
    expect(markup.match(/class="mica-picker-row chat-picker-option chat-provider-option/g)).toHaveLength(3)
    expect(markup).toContain('>us-codexgo<')
    expect(markup).toContain('>krill<')
    expect(markup).toContain('>未指定服务商<')
    expect(markup).toContain('>2 个模型<')
    expect(markup.match(/tabler-icon-chevron-right/g)).toHaveLength(3)
    expect(markup).not.toContain('>gpt-6-sol<')
    expect(markup).not.toContain('chat-effort-strip')
  })

  test('lists only the selected provider models on the second level', () => {
    const markup = render({ provider: 'us-codexgo' })
    expect(markup).toContain('>gpt-6-sol<')
    expect(markup).toContain('>gpt-6-fast<')
    expect(markup).toContain('title="us-codexgo/gpt-6-sol"')
    expect(markup).not.toContain('>deepseek-v4<')
    expect(markup).not.toContain('>local-model<')
    expect(markup).toContain('aria-label="返回服务商列表"')
    expect(markup.match(/aria-selected="true"/g)).toHaveLength(1)
    expect(markup).not.toContain('chat-provider-chevron')
  })

  test('hides another provider’s effort until one of its models is selected', () => {
    expect(render({ provider: 'krill' })).not.toContain('chat-effort-strip')
    expect(render({ provider: 'krill', selectedValue: 'krill/deepseek-v4' })).toContain('chat-effort-strip')
  })

  test('opens the provider-less group as a distinct second level', () => {
    const markup = render({ provider: '' })
    expect(markup).toContain('>local-model<')
    expect(markup).not.toContain('>gpt-6-sol<')
  })

  test('switches effort in a fixed row built from the model declared levels', () => {
    const markup = render({ provider: 'us-codexgo' })
    const chips = markup.match(/class="chat-effort-chip/g) || []
    // 每个档位一枚按钮，选中那枚多一个 `is-selected`
    expect(chips).toHaveLength(3)
    expect(markup).toContain('class="chat-effort-chip is-selected"')
    expect(markup).toContain('aria-checked="true"')
    expect(markup).toContain('>low<')
    expect(markup).toContain('>max<')
    // 档位行在 body 之后（body 是唯一滚动的地方）
    expect(markup.indexOf('chat-popover-body')).toBeLessThan(markup.indexOf('chat-effort-strip'))
    const bodyTag = popover.indexOf('<div className="chat-popover-body">')
    const bodyEnd = popover.indexOf('{children}</div>')
    expect(bodyTag).toBeGreaterThan(-1)
    expect(bodyEnd).toBeGreaterThan(bodyTag)
    expect(popover.slice(bodyEnd)).toContain('{footer}')
    expect(popover.slice(bodyTag, bodyEnd)).not.toContain('footer')
    expect(styleOf('.chat-effort-strip')).toContain('flex: none')
  })

  test('says so when the model declares no levels, and shows no row without a catalog', () => {
    expect(render({ provider: 'us-codexgo', efforts: [], effortValue: '—' })).toContain('chat-effort-empty')
    const unknown = render({ efforts: undefined, effortValue: '—' })
    expect(unknown).not.toContain('chat-effort-strip')
    expect(unknown).toContain('chat-popover-body')
  })
})
