import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ModelPickerPalette } from './ChatView'

const models = [
  { value: 'us-codexgo/gpt-6-sol', label: 'gpt-6-sol', detail: 'us-codexgo' },
  { value: 'krill/deepseek-v4', label: 'deepseek-v4', detail: 'krill' },
  { value: 'local-model', label: 'local-model', detail: '' }
]

const render = (props = {}) =>
  renderToStaticMarkup(
    createElement(ModelPickerPalette, {
      title: '选择模型',
      options: models,
      selectedValue: 'us-codexgo/gpt-6-sol',
      efforts: ['low', 'high', 'max'],
      effortValue: 'high',
      loading: false,
      error: '',
      onSelect: () => {},
      onSelectEffort: () => {},
      onClose: () => {},
      ...props
    })
  )

const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
const popover = readFileSync(new URL('./Popover.jsx', import.meta.url), 'utf8')
const styleOf = (selector) => css.match(new RegExp(`${selector}\\s*\\{([^}]+)\\}`))?.[1] || ''

describe('model palette', () => {
  test('lists the model, provider and check mark in one row without a search box', () => {
    const markup = render()
    // 模型通常只有几条：一次打开全列出来，不再先给一个搜索框
    expect(markup).not.toContain('chat-picker-search')
    expect(markup).not.toContain('combobox')
    for (const model of models) {
      expect(markup).toContain(`title="${model.value}"`)
      expect(markup).toContain(`>${model.label}<`)
      if (model.detail) expect(markup).toContain(`>${model.detail}<`)
    }
    expect(markup.match(/class="mica-picker-row chat-picker-option/g)).toHaveLength(models.length)
    expect(markup).toMatch(/class="mica-picker-label">gpt-6-sol<\/span><span class="mica-picker-meta" title="us-codexgo">us-codexgo<\/span><svg/)
    expect(styleOf('\\.main-chat \\.chat-picker-option')).toContain('grid-template-columns: minmax(0, 1fr) fit-content(38%) 14px')
  })

  test('checks the current model instead of offering a second level of menus', () => {
    const markup = render()
    expect(markup).toContain('aria-selected="true"')
    expect(markup.match(/aria-selected="true"/g)).toHaveLength(1)
    expect(markup).not.toContain('更多模型')
  })

  test('switches effort in a fixed row built from the model declared levels', () => {
    const markup = render()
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
    expect(render({ efforts: [], effortValue: '—' })).toContain('chat-effort-empty')
    const unknown = render({ efforts: undefined, effortValue: '—' })
    expect(unknown).not.toContain('chat-effort-strip')
    expect(unknown).toContain('chat-popover-body')
  })
})
