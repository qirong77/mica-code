import { describe, expect, test } from 'bun:test'
import {
  parseSessionMenuAction,
  retainPendingMenuNotices,
  runSessionMenuPluginAction,
  runSessionMenuPluginActionWithNotice,
  mergeMenuNotices,
  settleRetainedMenuNotices,
  sessionMenuPluginItems
} from './session-menu-plugins'

const plugin = (overrides = {}) => ({
  id: 'example-copy',
  name: 'Example Copy',
  icon: 'file-text',
  state: 'enabled',
  desktopSessionMenu: [{ label: '复制会话摘要', action: 'copy' }],
  ...overrides
})

describe('sessionMenuPluginItems', () => {
  test('lists enabled plugins that declare menu items', () => {
    const items = sessionMenuPluginItems([
      plugin(),
      plugin({ id: 'disabled', state: 'disabled' }),
      plugin({ id: 'no-menu', desktopSessionMenu: [] })
    ])
    expect(items).toEqual([
      {
        action: 'session-menu:example-copy:copy',
        label: '复制会话摘要',
        pluginId: 'example-copy',
        pluginAction: 'copy',
        icon: 'file-text'
      }
    ])
  })

  test('keeps the label and action from every declared item', () => {
    const items = sessionMenuPluginItems([
      plugin({
        desktopSessionMenu: [
          { label: '复制 Markdown', action: 'copy' },
          { label: '复制纯文本', action: 'copy-plain' }
        ]
      })
    ])
    expect(items.map((item) => item.action)).toEqual([
      'session-menu:example-copy:copy',
      'session-menu:example-copy:copy-plain'
    ])
  })

  // 摆位随清单一路带到菜单构建处：宿主不认识「谁该在最上面」，只看这个字段
  test('carries the declared position through', () => {
    const items = sessionMenuPluginItems([
      plugin({
        desktopSessionMenu: [
          { label: '快速压缩', action: 'quick', position: 'top' },
          { label: '复制', action: 'copy' }
        ]
      })
    ])
    expect(items.map((item) => item.position)).toEqual(['top', undefined])
  })

  // 同一个插件的好几项共用插件图标就分不出哪一行是哪件事，所以按行声明优先
  test('prefers the per-item icon and falls back to the plugin icon', () => {
    const items = sessionMenuPluginItems([
      plugin({
        desktopSessionMenu: [
          { label: '快速压缩', action: 'quick', icon: 'eraser' },
          { label: '复制', action: 'copy' }
        ]
      })
    ])
    expect(items.map((item) => item.icon)).toEqual(['eraser', 'file-text'])
  })

  test('leaves the icon out when neither the item nor the plugin declares one', () => {
    const items = sessionMenuPluginItems([
      plugin({ icon: '', desktopSessionMenu: [{ label: '复制', action: 'copy' }] })
    ])
    expect(items[0]).not.toHaveProperty('icon')
  })

  test('skips malformed entries instead of rendering a dead menu row', () => {
    const items = sessionMenuPluginItems([
      plugin({ desktopSessionMenu: [{ label: '复制' }, { action: 'copy' }, null] })
    ])
    expect(items).toEqual([])
  })

  test('tolerates missing data', () => {
    expect(sessionMenuPluginItems(undefined)).toEqual([])
    expect(sessionMenuPluginItems([plugin({ desktopSessionMenu: undefined })])).toEqual([])
  })

  // 两处右键共用一份清单：只对某一处生效的项必须在取项时就被过滤掉，否则侧栏会话行
  // 也会出现「快速压缩」这类只在正看着对话时讲得通的项。
  test('keeps items that do not name a surface in both menus', () => {
    const items = [plugin()]
    expect(sessionMenuPluginItems(items, 'sidebar').map((item) => item.pluginAction)).toEqual(['copy'])
    expect(sessionMenuPluginItems(items, 'chat').map((item) => item.pluginAction)).toEqual(['copy'])
  })

  test('drops items declared for the other surface', () => {
    const items = [
      plugin({
        desktopSessionMenu: [
          { label: '快速压缩', action: 'quick', surface: 'chat' },
          { label: '复制', action: 'copy' }
        ]
      })
    ]
    expect(sessionMenuPluginItems(items, 'sidebar').map((item) => item.pluginAction)).toEqual(['copy'])
    expect(sessionMenuPluginItems(items, 'chat').map((item) => item.pluginAction)).toEqual(['quick', 'copy'])
  })
})

describe('parseSessionMenuAction', () => {
  test('splits plugin id from action', () => {
    expect(parseSessionMenuAction('session-menu:user.demand-dev:copy')).toEqual({
      pluginId: 'user.demand-dev',
      pluginAction: 'copy'
    })
    expect(parseSessionMenuAction('session-menu:example-copy:copy-plain')).toEqual({
      pluginId: 'example-copy',
      pluginAction: 'copy-plain'
    })
  })

  test('returns null for actions that belong to something else', () => {
    expect(parseSessionMenuAction('annotation:labels:red')).toBeNull()
    expect(parseSessionMenuAction('pin')).toBeNull()
    expect(parseSessionMenuAction('session-menu:')).toBeNull()
    expect(parseSessionMenuAction('session-menu:only-plugin')).toBeNull()
    expect(parseSessionMenuAction('session-menu:plugin:')).toBeNull()
    expect(parseSessionMenuAction(undefined)).toBeNull()
  })
})

describe('runSessionMenuPluginAction', () => {
  const item = { pluginId: 'example-copy', pluginAction: 'copy' }
  const target = { id: 'tab-1', sessionId: 's-1', cwd: '/tmp/repo' }

  test('forwards the action to the host and copies the returned text', async () => {
    const calls = []
    const copied = []
    const result = await runSessionMenuPluginAction({
      item,
      target,
      run: async (payload) => {
        calls.push(payload)
        return { ok: true, copyText: '# 标题', message: '已复制 2 条对话' }
      },
      copy: async (text) => {
        copied.push(text)
        return true
      }
    })
    expect(calls).toEqual([
      { id: 'tab-1', pluginId: 'example-copy', action: 'copy', sessionId: 's-1', cwd: '/tmp/repo' }
    ])
    expect(copied).toEqual(['# 标题'])
    expect(result).toEqual({ ok: true, message: '已复制 2 条对话' })
  })

  test('defaults the message when the plugin copied without one', async () => {
    const result = await runSessionMenuPluginAction({
      item,
      target,
      run: async () => ({ ok: true, copyText: 'x' }),
      copy: async () => true
    })
    expect(result).toEqual({ ok: true, message: '已复制到剪贴板' })
  })

  test('surfaces a clipboard failure as an error instead of a silent no-op', async () => {
    const result = await runSessionMenuPluginAction({
      item,
      target,
      run: async () => ({ ok: true, copyText: 'x' }),
      copy: async () => false
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('剪贴板')
  })

  test('does not show the plugin success message when the clipboard write fails', async () => {
    const result = await runSessionMenuPluginAction({
      item,
      target,
      run: async () => ({ ok: true, copyText: '# 会话', message: '已复制会话摘要' }),
      copy: async () => false
    })
    expect(result).toEqual({ ok: false, message: '复制失败：剪贴板不可用' })
  })

  test('reports host rejections and thrown transport errors', async () => {
    const rejected = await runSessionMenuPluginAction({
      item,
      target,
      run: async () => ({ ok: false, error: '会话正在运行' }),
      copy: async () => true
    })
    expect(rejected).toEqual({ ok: false, message: '会话正在运行' })

    const thrown = await runSessionMenuPluginAction({
      item,
      target,
      run: async () => {
        throw new Error('host 不在')
      },
      copy: async () => true
    })
    expect(thrown.ok).toBe(false)
    expect(thrown.message).toContain('host 不在')
  })

  test('rejects an item without a plugin action', async () => {
    const result = await runSessionMenuPluginAction({ item: { pluginId: 'x' }, target })
    expect(result).toEqual({ ok: false, message: '插件动作无效' })
  })
})

describe('runSessionMenuPluginActionWithNotice', () => {
  test('shows progress before a slow model action resolves, then updates the same notice', async () => {
    const notices = []
    const pending = new Set()
    let finish
    const run = () => new Promise((resolve) => { finish = resolve })
    const action = runSessionMenuPluginActionWithNotice({
      item: { pluginId: 'session-compact', pluginAction: 'compact', label: '压缩' },
      target: { sessionId: 's-1' },
      run,
      appendNotice: (text, variant, status) => {
        notices.push({ text, variant, status })
        return 'notice-1'
      },
      updateNotice: (id, text, variant, status) => notices.push({ id, text, variant, status }),
      onPendingChange: (id, active) => active ? pending.add(id) : pending.delete(id)
    })
    expect(notices).toEqual([{ text: '正在压缩…', variant: 'info', status: 'running' }])
    expect(pending.has('notice-1')).toBe(true)
    finish({ ok: true, message: '压缩完成' })
    expect(await action).toEqual({ ok: true, message: '压缩完成' })
    expect(notices[1]).toEqual({ id: 'notice-1', text: '压缩完成', variant: 'info', status: 'success' })
    expect(pending.size).toBe(0)
  })

  test('updates progress to an error and clears the pending marker when the host rejects', async () => {
    const notices = []
    const pending = new Set()
    const result = await runSessionMenuPluginActionWithNotice({
      item: { pluginId: 'session-compact', pluginAction: 'compact', label: '压缩' },
      run: async () => { throw new Error('请求超时') },
      appendNotice: (text, variant) => {
        notices.push({ text, variant })
        return 'notice-2'
      },
      updateNotice: (id, text, variant) => notices.push({ id, text, variant }),
      onPendingChange: (id, active) => active ? pending.add(id) : pending.delete(id)
    })
    expect(result.ok).toBe(false)
    expect(notices[1]).toEqual({ id: 'notice-2', text: '插件动作失败：请求超时', variant: 'error' })
    expect(pending.size).toBe(0)
  })
})

test('history replacement keeps queued prompts and pending menu progress, not old notices', () => {
  const queued = { id: 'queued', queued: true }
  const pending = { id: 'progress', kind: 'notice', text: '正在压缩…' }
  const old = { id: 'old', kind: 'notice' }
  expect(retainPendingMenuNotices([old, queued, pending], new Set(['progress']))).toEqual([
    queued, pending
  ])
})

test('a persisted notice with the same text supersedes the local progress row', () => {
  const pending = { id: 'progress', kind: 'notice', text: '快速压缩完成：180K → 约 60K' }
  const other = { id: 'other', kind: 'notice', text: '正在压缩…' }
  const persisted = [{ kind: 'notice', text: '快速压缩完成：180K → 约 60K' }]
  expect(
    retainPendingMenuNotices([pending, other], new Set(['progress', 'other']), persisted)
  ).toEqual([other])
})

test('a completed menu notice survives a late reload that does not carry it yet', () => {
  // 压缩动作先回包、historyReplaced 后到：本地结果行还在，重载的 rows 里没有它。
  // 这时不能把本地行当旧通知丢掉，否则用户只看到「压缩完成」闪一下。
  const result = { id: 'result', kind: 'notice', text: '快速压缩完成：180K → 约 60K' }
  const retained = new Set(['result'])
  const pending = new Set()
  expect(settleRetainedMenuNotices([result], pending, retained, [])).toEqual([result])
  expect([...retained]).toEqual(['result'])
})

test('a retained notice hands over once the reloaded history contains the same text', () => {
  const result = { id: 'result', kind: 'notice', text: '快速压缩完成：180K → 约 60K' }
  const retained = new Set(['result'])
  const persisted = [{ kind: 'notice', text: '快速压缩完成：180K → 约 60K' }]
  expect(settleRetainedMenuNotices([result], new Set(), retained, persisted)).toEqual([])
  expect([...retained]).toEqual([])
})

test('a pending notice still survives the first reload while the action is running', () => {
  const progress = { id: 'progress', kind: 'notice', text: '正在快速压缩…' }
  const retained = new Set()
  const pending = new Set(['progress'])
  expect(settleRetainedMenuNotices([progress], pending, retained, [])).toEqual([progress])
  expect([...pending]).toEqual(['progress'])
})

test('history restore keeps an in-flight menu notice without matching an older command notice', () => {
  const progress = { id: 'current', kind: 'notice', text: '正在压缩会话…' }
  const queued = { id: 'queued', kind: 'message', role: 'user', text: '下一轮', queued: true }
  const oldResult = {
    id: 'old-result',
    kind: 'notice',
    text: '上次压缩完成',
    command: 'session-compact'
  }
  const restored = [{ id: 'history-0', kind: 'message', role: 'user', text: 'hello' }, oldResult]
  const pending = new Set(['current'])
  const retained = new Set()

  expect(mergeMenuNotices([oldResult, queued, progress], restored, pending, retained)).toEqual([
    ...restored,
    queued,
    progress
  ])
})

test('history restore hands a menu result to persisted history by text, not command', () => {
  const result = {
    id: 'current',
    kind: 'notice',
    text: '快速压缩完成：180K → 约 60K',
    variant: 'compact'
  }
  const persisted = [
    {
      id: 'history-result',
      kind: 'notice',
      text: result.text,
      command: 'session-compact'
    }
  ]
  const retained = new Set(['current'])
  expect(mergeMenuNotices([result], persisted, new Set(), retained)).toEqual(persisted)
  expect([...retained]).toEqual([])
})

test('history arriving before the action result does not leave progress beside its saved result', () => {
  const progress = { id: 'current', kind: 'notice', text: '正在压缩会话…' }
  const persisted = {
    id: 'history-result',
    kind: 'notice',
    text: '快速压缩完成：180K → 约 60K'
  }
  const pending = new Set(['current'])
  // The page cannot safely identify this different-text notice as the current
  // action's result yet; an older compact notice is allowed to exist in the
  // same history. Keep the live progress until the action response changes it
  // to the exact result text, then the next replacement hands it over.
  expect(mergeMenuNotices([progress], [persisted], pending, new Set())).toEqual([
    persisted,
    progress
  ])
  expect([...pending]).toEqual(['current'])
})
