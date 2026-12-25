import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import Collapse, { CollapsePreview } from './Collapse'

/**
 * 折叠面（文件树目录、会话分组、侧栏分区）共用 `Collapse`。
 *
 * 这里钉两件在静态渲染下就能验证的事：收起时内容**不挂载**（文件树的懒加载靠它，
 * 否则整个 node_modules 都会在没有展开时先渲染出来），展开时带的是可过渡的那两层
 * 盒子。首屏不重播展开动画，后续反向与卸载由共享 hook 和浏览器过渡处理。
 */
const RENDERER_DIR = resolve(dirname(fileURLToPath(import.meta.url)))
const appCss = readFileSync(resolve(RENDERER_DIR, '../assets/app.css'), 'utf8')

describe('Collapse', () => {
  it('长文收起保留可读预览，全文只挂一份，展开时不再裁剪', () => {
    for (const open of [false, true]) {
      const html = renderToStaticMarkup(
        <CollapsePreview lines={10} open={open}>
          整段文字
        </CollapsePreview>
      )
      expect(html.match(/整段文字/g)).toHaveLength(1)
      expect(html).toContain('--preview-height:10lh')
      expect(html.includes('is-expanded')).toBe(open)
      expect(html).not.toContain('aria-hidden')
    }
  })

  it('展开时内容挂在可过渡的盒子里', () => {
    const html = renderToStaticMarkup(
      <Collapse open>
        <p>子目录</p>
      </Collapse>
    )
    expect(html).toContain('motion-collapse is-expanded')
    expect(html).not.toContain('data-fold-enter')
    expect(html).not.toContain('--collapse-duration')
    expect(html).toContain('motion-collapse-clip')
    expect(html).toContain('motion-collapse-body')
    expect(html).toContain('<p>子目录</p>')
  })

  it('显式时长按毫秒传给网格，0 也不能回退到默认时长', () => {
    for (const duration of [0, 220]) {
      const html = renderToStaticMarkup(<Collapse open duration={duration}>正文</Collapse>)
      expect(html).toContain(`--collapse-duration:${duration}ms`)
    }
  })

  it('收起时内容不挂载', () => {
    const html = renderToStaticMarkup(
      <Collapse open={false}>
        <p>子目录</p>
      </Collapse>
    )
    expect(html).toBe('')
  })

  it('收起的长列表不会在父组件更新时构造整份行', () => {
    let calls = 0
    const rows = () => `第 ${++calls} 次生成`
    expect(renderToStaticMarkup(<Collapse open={false}>{rows}</Collapse>)).toBe('')
    expect(renderToStaticMarkup(<Collapse open>{rows}</Collapse>)).toContain('第 1 次生成')
  })

  it('展开状态不隐藏内容（aria-hidden 只在收起的那几帧出现）', () => {
    const html = renderToStaticMarkup(
      <Collapse open>
        <p>子目录</p>
      </Collapse>
    )
    expect(html).not.toContain('aria-hidden')
  })
})

describe('折叠的样式契约', () => {
  it('用 grid-template-rows 的两个端点，而不是固定高度', () => {
    expect(appCss).toMatch(/\.motion-collapse \{[^}]*grid-template-rows: 0fr/)
    expect(appCss).toMatch(/\.motion-collapse\.is-expanded \{[^}]*grid-template-rows: 1fr/)
    expect(appCss).toMatch(/transition: grid-template-rows var\(--collapse-duration, var\(--motion-collapse\)\) var\(--ease-soft\)/)
    expect(appCss).toMatch(/@starting-style\s*\{\s*\.motion-collapse\.is-expanded\[data-fold-enter\]/)
  })

  it('裁剪层允许内容收缩，收起过程不接收点击', () => {
    expect(appCss).toMatch(/\.motion-collapse-clip \{[^}]*min-height: 0/)
    expect(appCss).toMatch(/\.motion-collapse-clip \{[^}]*overflow: hidden/)
    expect(appCss).toContain('.motion-collapse:not(.is-expanded) .motion-collapse-clip')
    expect(appCss).toContain('pointer-events: none')
  })
})
