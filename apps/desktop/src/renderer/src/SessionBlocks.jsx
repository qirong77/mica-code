import { useEffect, useRef, useState } from 'react'

// 同一个滚动容器内，首项是吸顶工具栏，末项是整份列表（包括虚拟占位）。
// 只观察这三处，折叠、分页和筛选变化都能更新边缘，滚动不触发 React 渲染。
export function observeSessionEdges(scroll) {
  const frame = scroll.parentElement
  const toolbar = scroll.firstElementChild
  const sync = () => {
    const range = scroll.scrollHeight - scroll.clientHeight
    // 触控回弹和缩放时 scrollTop 可能越界或只差零点几像素。
    const top = Math.max(0, scroll.scrollTop)
    frame.toggleAttribute('data-fade-top', range > 1 && top > 1)
    frame.toggleAttribute('data-fade-bottom', range - top > 1)
  }
  const measure = () => {
    const height = toolbar.offsetHeight
    sync()
    frame.style.setProperty('--session-toolbar-height', `${height}px`)
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  observer?.observe(scroll)
  observer?.observe(toolbar)
  observer?.observe(scroll.lastElementChild)
  scroll.addEventListener('scroll', sync, { passive: true })
  measure()
  return () => {
    scroll.removeEventListener('scroll', sync)
    observer?.disconnect()
  }
}

// Recent 和时间筛选是同样的单行列表。按页保留原来的总高度，分页数字、
// 分桶、父子关系和滚动位置都沿用整份列表，长按菜单或重命名不随滚动卸载。
const PAGE_SIZE = 24

export function SessionBlocks({ blocks, mobile, scrollRef, retain, children }) {
  if (!mobile || blocks.length <= PAGE_SIZE * 3 || typeof IntersectionObserver !== 'function') {
    return blocks.map(children)
  }
  return (
    <WindowedBlocks blocks={blocks} scrollRef={scrollRef} retain={retain}>
      {children}
    </WindowedBlocks>
  )
}

function WindowedBlocks({ blocks, scrollRef, retain, children }) {
  const count = Math.ceil(blocks.length / PAGE_SIZE)
  const pages = useRef(new Map())
  const [visible, setVisible] = useState(() => new Set([0, 1]))
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        setVisible((current) => {
          const next = new Set(current)
          for (const entry of entries) {
            const page = Number(entry.target.dataset.sessionPage)
            if (entry.isIntersecting) next.add(page)
            else next.delete(page)
          }
          return next
        })
      },
      { root: scrollRef.current, rootMargin: '600px 0px' }
    )
    for (const page of pages.current.values()) observer.observe(page)
    return () => observer.disconnect()
  }, [count, scrollRef])

  const pinned = new Set()
  for (const id of retain) {
    if (!id) continue
    const index = blocks.findIndex((block) => block.row?.session.id === id)
    if (index >= 0) pinned.add(Math.floor(index / PAGE_SIZE))
  }
  return Array.from({ length: count }, (_, page) => {
    const start = page * PAGE_SIZE
    const size = Math.min(PAGE_SIZE, blocks.length - start)
    const mounted = visible.has(page) || pinned.has(page)
    // min-h-6 和分桶标题 h-5 + mt-1 均占 1.5rem，行间 gap-px 也算入占位。
    return (
      <li
        key={page}
        role="presentation"
        ref={(node) => {
          if (node) pages.current.set(page, node)
          else pages.current.delete(page)
        }}
        data-session-page={page}
        style={mounted ? undefined : { height: `calc(${size * 1.5}rem + ${size - 1}px)` }}
      >
        {mounted && (
          <ul role="presentation" className="flex flex-col gap-px">
            {blocks.slice(start, start + size).map(children)}
          </ul>
        )}
      </li>
    )
  })
}
