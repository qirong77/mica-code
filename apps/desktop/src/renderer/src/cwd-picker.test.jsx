import { describe, expect, test } from 'bun:test'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { CwdPicker } from './CwdPicker'

const workspace = {
  id: 'ws_1',
  name: '两个仓库',
  paths: ['/repo/one', '/repo/two'],
  prompt: '先看两边改动',
  readProjectInstructions: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z'
}

const noop = () => {}

function render(props = {}, childrenProps = {}) {
  return renderToStaticMarkup(
    createElement(CwdPicker, {
      cwd: '/repo/one',
      recent: [{ path: '/repo/one', usedAtMs: 0, sessionCount: 3 }],
      workspaces: [workspace],
      onClose: noop,
      onApply: noop,
      onApplyWorkspace: async () => true,
      onInsertPrompt: noop,
      onSaveWorkspace: async () => ({ ok: true }),
      ...props
    })
  )
}

describe('CwdPicker workspaces', () => {
  test('lists workspaces above recent directories with their own header and actions', () => {
    const html = render()
    expect(html).toContain('项目与工作区')
    expect(html).toContain('工作区')
    expect(html).toContain('最近目录')
    expect(html).toContain('两个仓库')
    expect(html).toContain('2 个目录')
    expect(html).toContain('/repo/one · /repo/two')
    // 当前会话就在这个工作区的主目录里
    expect(html).toContain('当前')
    // 行尾动作：插入默认 prompt / 编辑
    expect(html).toContain('插入默认 prompt')
    expect(html).toContain('编辑工作区')
    expect(html).toContain('新建')
  })

  test('shows a hint instead of an empty workspace group', () => {
    const html = render({ workspaces: [] })
    expect(html).toContain('把常一起改的几个目录存成一个工作区')
    expect(html).not.toContain('插入默认 prompt')
  })
})
