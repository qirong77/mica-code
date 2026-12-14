import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionBlocks } from './SessionBlocks'

function render({ mobile = true, count = 1100, retain = [], supported = true } = {}) {
  const original = globalThis.IntersectionObserver
  try {
    globalThis.IntersectionObserver = supported ? class {} : undefined
    const blocks = Array.from({ length: count }, (_, i) => ({ row: { session: { id: `s${i}` } } }))
    const rendered = []
    const html = renderToStaticMarkup(
      createElement(
        SessionBlocks,
        { mobile, blocks, retain, scrollRef: { current: null } },
        (block) => {
          const id = block.row.session.id
          rendered.push(id)
          return createElement('li', { key: id }, id)
        }
      )
    )
    return { rendered, html }
  } finally {
    if (original === undefined) delete globalThis.IntersectionObserver
    else globalThis.IntersectionObserver = original
  }
}

describe('手机会话列表', () => {
  it('首屏不生成千行元素，远处需要定位或编辑的条目保留原位置', () => {
    const { rendered, html } = render({ retain: ['s1080', 's883'] })
    expect(rendered.length).toBeLessThan(100)
    expect(rendered[0]).toBe('s0')
    expect(rendered).toContain('s1080')
    expect(rendered).toContain('s883')
    expect(rendered).not.toContain('s501')
    expect(html).toContain('height:calc(36rem + 23px)')
    expect(rendered).toEqual([...new Set(rendered)].sort((a, b) => +a.slice(1) - +b.slice(1)))
  })

  it('桌面、短列表和不支持观察器的浏览器直接渲染', () => {
    expect(render({ count: 30 }).rendered).toHaveLength(30)
    expect(render({ mobile: false }).rendered).toHaveLength(1100)
    expect(render({ supported: false }).rendered).toHaveLength(1100)
  })
})
