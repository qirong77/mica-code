import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { observeSessionEdges, SessionBlocks } from './SessionBlocks'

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

it('仅有更多内容的边缘渐隐，跟随工具栏、列表和视口变化，不改滚动位置', () => {
  const original = globalThis.ResizeObserver
  const observed = new Set()
  const edges = new Set()
  let resize
  let toolbarHeight
  const scroll = Object.assign(new EventTarget(), {
    parentElement: {
      toggleAttribute: (name, show) => (show ? edges.add(name) : edges.delete(name)),
      style: {
        setProperty: (name, value) => {
          if (name === '--session-toolbar-height') toolbarHeight = value
        }
      }
    },
    firstElementChild: { offsetHeight: 70 },
    lastElementChild: {},
    clientHeight: 300,
    scrollHeight: 600,
    scrollTop: 0
  })
  const move = (top) => {
    scroll.scrollTop = top
    scroll.dispatchEvent(new Event('scroll'))
    expect(scroll.scrollTop).toBe(top)
  }
  try {
    globalThis.ResizeObserver = class {
      constructor(callback) {
        resize = callback
      }
      observe(node) {
        observed.add(node)
      }
      disconnect() {
        observed.clear()
      }
    }
    const stop = observeSessionEdges(scroll)
    expect(observed).toEqual(new Set([scroll, scroll.firstElementChild, scroll.lastElementChild]))
    expect(toolbarHeight).toBe('70px')
    expect([...edges]).toEqual(['data-fade-bottom'])
    move(122)
    expect(edges).toEqual(new Set(['data-fade-top', 'data-fade-bottom']))
    move(299.5)
    expect([...edges]).toEqual(['data-fade-top'])
    scroll.firstElementChild.offsetHeight = 90
    scroll.scrollHeight = 300
    resize()
    expect(toolbarHeight).toBe('90px')
    expect(edges.size).toBe(0)
    move(-5)
    expect(edges.size).toBe(0)
    scroll.clientHeight = 200
    resize()
    expect([...edges]).toEqual(['data-fade-bottom'])
    stop()
    expect(observed.size).toBe(0)
    move(100)
    expect([...edges]).toEqual(['data-fade-bottom'])
  } finally {
    if (original === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = original
  }
})
