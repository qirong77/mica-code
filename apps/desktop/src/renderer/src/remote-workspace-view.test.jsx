import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as rootReact from '../../../../../node_modules/react/index.js'
mock.module(import.meta.dir + '/../../../node_modules/react/index.js', () => rootReact)
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
const { createPluginHostApi } = await import('./plugin-host.js')
const { PluginPage } = await import('./PluginPage.jsx')
const { Page, Composer, Launcher, RemoteActionMenu, ConnectedDeviceList } = await import('../../../../../plugins/cloud-sync/desktop.jsx')
const { remoteActionItems, remoteActionTarget } = await import('../../../../../plugins/cloud-sync/remote-workspace.js')

/**
 * 远程工作区在渲染层这一侧的三件事：
 * 1. 宿主给的那条通用能力——`api.openPage({ search })` 按 id 打开插件自己的整页；
 *    `api.page.pin()` 把那个页面的真地址钉在当前窗口上（刷新留在原处）。
 * 2. 那两屏画出来是什么：选择面（设备 / 目录 / 最近对话）与对话面。
 * 3. 边界：远程界面**不许**挂本机对话、不许碰本机会话 / 终端 / 模型，也不许把执行端
 *    的路径变成这台机器上的「打开文件」动作。这几条靠读源码断言，不靠自觉。
 */

const originalWindow = globalThis.window

beforeEach(() => {
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:8787', search: '' },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  }
})

afterEach(() => {
  if (originalWindow === undefined) delete globalThis.window
  else globalThis.window = originalWindow
  delete globalThis.window?.__micaDesktopAction
})

const pageApi = (search, ui = { AskDock: () => null }) => ({
  pluginId: 'remote-sample',
  launcher: {
    request: async () => ({ devices: [], recent: [] })
  },
  ui,
  page: { search: () => search, setSearch: () => {} }
})

describe('打开插件自己的整页', () => {
  test('按 id 发出通用意图，带上要开的那一块；宿主没这一层时如实回 false', () => {
    const intents = []
    globalThis.window.__micaDesktopAction = (intent) => {
      intents.push(intent)
      return intent.type === 'openPluginPage'
    }
    const api = createPluginHostApi('remote-sample')
    expect(api.openPage({ search: { view: 'remote', conversationId: 'c-1', cwd: '' } })).toBe(true)
    expect(intents).toEqual([
      { type: 'openPluginPage', pluginId: 'remote-sample', search: { view: 'remote', conversationId: 'c-1' } }
    ])
    delete globalThis.window.__micaDesktopAction
    expect(api.openPage({ search: { view: 'remote' } })).toBe(false)
  })
})

describe('把整页钉在窗口地址上', () => {
  test('页面要求 pin 时，宿主拿到的是这个页面的真地址（带当前查询串）', () => {
    const pinned = []
    const entry = {
      id: 'remote-sample',
      label: 'Remote',
      page: { title: 'Remote' },
      module: {
        Page: ({ api }) => {
          api.page.pin()
          return createElement('div', null, api.page.url({ view: 'remote', conversationId: 'c-1' }))
        }
      }
    }
    const html = renderToStaticMarkup(
      createElement(PluginPage, {
        entry,
        onClose: () => {},
        onPin: (url) => {
          pinned.push(url)
          return true
        }
      })
    )
    expect(pinned).toEqual(['http://127.0.0.1:8787/plugins/pages/remote-sample'])
    // 地址对象本身也是可复制的真地址，pin 只是把窗口地址定到同一处
    expect(html).toContain('/plugins/pages/remote-sample?view=remote&amp;conversationId=c-1')
  })
})

describe('选择面', () => {
  test('工作区直接显示设备选择，连接设置从插件面板进入', () => {
    for (const search of [{}, { view: 'remote' }]) {
      const html = renderToStaticMarkup(createElement(Page, { api: pageApi(search) }))
      for (const text of ['远程工作区', '可用的电脑', 'mica-cloud 设置', '工作区设置', '切回本机']) expect(html).toContain(text)
      for (const text of ['配对码', '同步口令', '立即同步']) expect(html).not.toContain(text)
    }
  })
})

describe('对话面', () => {
  test('身份行写着绑定到哪台机器哪个目录，并且没有本机对话框', () => {
    const api = pageApi({ view: 'remote', conversationId: 'c-1', deviceId: 'd-1', cwd: '/srv/app' })
    const html = renderToStaticMarkup(createElement(Page, { api }))
    expect(html).toContain('/srv/app')
    expect(html).toContain('远程会话')
    // 还没有第一次 remotePoll 的状态时，输入条说明「还没连上」，而不是假装能发
    expect(html).toContain('还没连上那台电脑')
    // 本机对话的痕迹一个都不该有
    expect(html).not.toContain('chat-composer')
    expect(html).not.toContain('chat-ask-card')
  })

  test('没有问答界面时不许发：说明去哪儿发，而不是把话发进没人能答的会话', () => {
    const api = pageApi({ view: 'remote', conversationId: 'c-1', deviceId: 'd-1', cwd: '/srv/app' }, {})
    const html = renderToStaticMarkup(createElement(Page, { api }))
    expect(html).toContain('这个窗口没有问答界面')
    // 输入条与按钮都按「发不出去」画
    expect(html).toContain('disabled')
  })

  test('头部有一枚「远程动作」按钮（键盘 / 触屏可达），菜单默认不展开', () => {
    const api = pageApi({ view: 'remote', conversationId: 'c-1', deviceId: 'd-1', cwd: '/srv/app' })
    const html = renderToStaticMarkup(createElement(Page, { api }))
    expect(html).toContain('远程动作')
    // 没打开之前不画菜单：动作是用户主动要的，不是页面一进来就摊在脸上
    expect(html).not.toContain('这些动作在那台电脑上执行')
  })

  test('地址里只有会话 id、没有电脑或目录：不猜，请人回去重新选', () => {
    const api = pageApi({ view: 'remote', conversationId: 'c-1' })
    const html = renderToStaticMarkup(createElement(Page, { api }))
    expect(html).toContain('缺少电脑或项目')
    expect(html).toContain('回到设备列表重新选')
    // 缺目标三件时连发送都不该摆出来可用
    expect(html).toContain('disabled')
  })
})

describe('浮窗入口', () => {
  test('清单 desktop.launcher 的那一屏就是同一份远程工作区（默认落在选择面）', () => {
    const html = renderToStaticMarkup(
      createElement(Launcher, {
        api: {
          launcher: { request: async () => ({ devices: [], recent: [] }), close: async () => {} },
          ui: { AskDock: () => null }
        }
      })
    )
    expect(html).toContain('远程工作区')
    expect(html).toContain('可用的电脑')
    // 浮窗没有「本机页面」可回，按钮说的是「收起」
    expect(html).toContain('收起')
    expect(html).not.toContain('切回本机')
  })
})

describe('远程动作菜单', () => {
  const status = (patch = {}) => ({
    conversationId: 'c-1',
    deviceId: 'd-1',
    deviceName: 'office-mac',
    cwd: '/srv/app',
    sessionId: 's-1',
    peerOnline: true,
    ready: true,
    pending: null,
    awaitingConfirmation: false,
    actions: ['commit', 'compact-tool-results', 'compact-quick', 'compact-model'],
    operation: null,
    ...patch
  })
  const render = (live) => {
    const target = remoteActionTarget(
      { conversationId: 'c-1', deviceId: 'd-1', cwd: '/srv/app' },
      live
    )
    return renderToStaticMarkup(
      createElement(RemoteActionMenu, {
        x: 12,
        y: 24,
        target,
        items: remoteActionItems(live, 'c-1'),
        busy: false,
        onRun: () => {},
        onClose: () => {}
      })
    )
  }

  test('第一行就是「发给哪台机器、哪个目录」，四项动作都在菜单里', () => {
    const html = render(status())
    expect(html).toContain('office-mac')
    expect(html).toContain('/srv/app')
    expect(html).toContain('这些动作在那台电脑上执行')
    for (const label of ['Commit', '快速压缩', '快速压缩（强力）', '模型压缩']) {
      expect(html).toContain(`>${label}</span>`)
    }
    // 只提供这四个远程动作：重试 / Fork / 分享 / Clear 这些本机项一个都不许出现
    for (const local of ['重试', 'Fork', '分享链接', 'Clear', '查看详情', '交接并压缩']) {
      expect(html).not.toContain(local)
    }
  })

  test('旧执行端（没有 actions）与离线时四项都禁用，理由写在该行的 title 上', () => {
    const oldPeer = render(status({ actions: undefined }))
    expect(oldPeer).toContain('执行端尚未提供这个动作')
    expect(oldPeer).toContain('disabled')
    const offline = render(status({ peerOnline: false }))
    expect(offline).toContain('那台电脑现在不在线')
    expect(offline).toContain('disabled')
  })

  test('压缩要求真有会话且空闲，Commit 不受这条限制', () => {
    // 新草稿：会话还没落到那台电脑上，压缩禁用、Commit 仍可点
    const draft = render(status({ sessionId: '' }))
    expect(draft).toContain('这条会话还没落到那台电脑上')
    // 一轮在跑：压缩禁用（会把这轮拆掉），Commit 照旧
    const running = render(status({ pending: 'r-1' }))
    expect(running).toContain('那一轮还在跑，等它结束再压缩')
  })

  test('执行端自己在压（maintenance）：三个压缩禁用，Commit 仍可点', () => {
    const disabledCount = (html) => (html.match(/disabled=""/g) || []).length
    // 四项全支持且一切正常时一个都不禁用
    expect(disabledCount(render(status()))).toBe(0)
    // maintenance：「压缩」——只剩 Commit 可点
    const compacting = render(status({ maintenance: '压缩' }))
    expect(disabledCount(compacting)).toBe(3)
    expect(compacting).toContain('那台电脑正在压缩')
    // 离线时四条全禁用（对照，说明上面那个 3 不是巧合）
    expect(disabledCount(render(status({ peerOnline: false })))).toBe(4)
  })
})

describe('输入框入口', () => {
  test('只列在线设备，添加设备始终是最后一个动作', () => {
    const catalog = {
      devices: [
        { deviceId: 'a', name: 'Office Mac', online: true, workspaces: ['/project'] },
        { deviceId: 'b', name: 'Offline Mac', online: false }
      ],
      recent: [{ conversationId: 'c', title: 'Remote conversation' }]
    }
    const render = (props) => renderToStaticMarkup(createElement(ConnectedDeviceList, props))
    const buttons = (html) => Array.from(html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs), ([, body]) => body.replace(/<[^>]+>/g, ''))
    const html = render({ catalog })
    expect(buttons(html)).toEqual(['Office Mac', '添加设备'])
    expect(html).not.toContain('/project')
    expect(html).not.toContain('Remote conversation')
    for (const [props, text] of [[{}, '暂无已连接设备'], [{ loading: true }, '正在读取设备'], [{ error: '连接失败' }, '连接失败']]) {
      expect(render(props)).toContain(text)
      expect(buttons(render(props))).toEqual(['添加设备'])
    }
  })

  test('设备入口使用工具条按钮，设备选择菜单初始收起', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, { api: { launcher: null, openPage: () => true }, isMobile: false })
    )
    expect(html).toContain('arco-btn chat-context-action cloud-sync-device-trigger')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('设备')
  })
})

describe('界面边界', () => {
  const source = readFileSync(new URL('../../../../../plugins/cloud-sync/desktop.jsx', import.meta.url), 'utf8')

  test('只走启动器的 remote* 通道，不挂本机对话与发送', () => {
    for (const action of [
      "'remoteDevices'",
      "'remoteOpen'",
      "'remotePoll'",
      "'remoteSend'",
      "'remoteAbort'",
      "'remoteAnswer'",
      "'remoteAskActivity'",
    ]) {
      expect(source).toContain(action)
    }
    expect(source).not.toContain('ChatView')
    expect(source).not.toContain('window.mica.chat')
    expect(source).not.toContain('api.sessions')
    expect(source).not.toContain('chat.send')
    // 不发 remoteClose：回到本机对话只是「收起这一层」，那条远程会话还留在对端
    expect(source).not.toContain('remoteClose')
    // 也不要偷偷用本机终端 / 文件 / Git
    expect(source).not.toContain('window.mica.terminal')
    expect(source).not.toContain('openPath')
    // 业务逻辑在插件目录里：界面不反向 import 渲染层的私有模块
    expect(source).toContain("from './remote-workspace.js'")
    expect(source).not.toContain('apps/desktop/src/renderer')
  })

  test('执行端的路径只是文字：不挂 Markdown、路径链接或打开文件动作', () => {
    expect(source).not.toContain('onOpenFile')
    expect(source).not.toContain('PathToken')
    expect(source).not.toContain('ui?.Markdown')
    // 同一份文本必须是纯文字块（pre-wrap），不能让路径变成可点的东西
    expect(source).toContain('cloud-sync-row-text')
  })

  test('请求 id 来自共享模块，不在界面里现编', () => {
    expect(source).toContain('newRequestId')
    expect(source).not.toContain('Math.random().toString(36)')
  })

  test('中止 / 回答 / 正在编辑都带 status.pending 那个轮次 id，不现编答案 id', () => {
    expect(source).toContain('remoteTurnRequestId')
    expect(source).not.toContain('ask.requestId')
    expect(source).not.toContain('answerIdsRef')
  })

  test('进远程工作区就把地址钉住，切回本机才回根地址', () => {
    expect(source).toContain('api?.page?.pin?.()')
    expect(source).toContain('api?.page?.close?.()')
  })

  test('提交与压缩只走 remoteAction：菜单用共享 MenuList/MenuItem，目标取打开时的快照', () => {
    expect(source).toContain("call('remoteAction'")
    expect(source).toContain('remoteActionTarget')
    expect(source).toContain('remoteActionRequest')
    expect(source).toContain('remoteActionBlock')
    // 菜单表面而不是自绘浮层：项目共用的是 MenuList / MenuItem
    expect(source).toContain('MenuList')
    expect(source).toContain('MenuItem')
    // 右键与「⋯」按钮打开的是同一份菜单
    expect(source).toContain('onContextMenu')
    expect(source).toContain('openActionMenu')
    // 不在本机跑 commit / 压缩，也不借本机会话菜单去执行
    expect(source).not.toContain('sessionMenuRun')
    expect(source).not.toContain('chat:commit')
    expect(source).not.toContain('mica commit')
    expect(source).not.toContain('session-compact')
  })

  test('每次远程调用都带目标三件，回包按三件对齐（换会话 / 换目录都挡）', () => {
    // 三件来自地址，不靠 status（首次进入时还没有状态）
    expect(source).toContain('remoteRouteTarget')
    expect(source).toContain('...routeTarget')
    // 落地前判「是不是这条路由的」；发出去的每条 remote* 都用 ...target
    expect(source).toContain('remoteStatusFitsRoute')
    expect(source).toContain('remoteRouteMismatch')
    expect(source).toContain('sameRemoteTarget')
    const payloads = Array.from(
      source.matchAll(/call\('remote(?:Poll|Send|Abort|Answer|AskActivity)',\s*\{([^}]*)\}/g)
    )
    expect(payloads.length).toBeGreaterThanOrEqual(4)
    for (const [, body] of payloads) {
      expect(body).toMatch(/\.\.\.(target|routeTarget)/)
    }
    // 同一条会话换了目录时要说清楚，而不是默默画另一条
    expect(source).toContain('重新选择')
  })
})
