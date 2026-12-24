import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { CwdPicker } from './CwdPicker'

const noop = () => {}

function render(props = {}) {
  return renderToStaticMarkup(
    createElement(CwdPicker, {
      cwd: '/repo/one',
      recent: [{ path: '/repo/one' }, { path: '/repo/two' }],
      onClose: noop,
      onApply: noop,
      ...props
    })
  )
}

describe('CwdPicker', () => {
  test('lists recent paths under a single header, with the current one marked', () => {
    const html = render()
    expect(html).toContain('选择项目目录')
    expect(html).toContain('最近路径')
    expect(html).toContain('选择文件夹…')
    expect(html).toContain('/repo/two')
    expect(html).toContain('当前')
  })

  test('has no workspace group or workspace-only actions', () => {
    const html = render()
    expect(html).not.toContain('工作区')
    expect(html).not.toContain('插入默认 prompt')
    expect(html).not.toContain('编辑工作区')
    expect(html).not.toContain('新建')
  })

  test('falls back to the current directory when there is no recent path', () => {
    const html = render({ recent: [] })
    expect(html).toContain('/repo/one')
    expect(html).toContain('当前')
  })

  test('never grows an in-app directory browser again', () => {
    const source = readFileSync(new URL('./CwdPicker.jsx', import.meta.url), 'utf8')
    expect(source).not.toContain('DirectoryPicker')
    expect(source).toContain('当前宿主没有系统文件夹选择器')
  })
})
