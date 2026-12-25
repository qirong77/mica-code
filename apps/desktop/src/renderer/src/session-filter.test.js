import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionTimeRange } from './SessionTimeRange'
import { chooseMachineOption, NEW_MACHINE_OPTION } from './SessionFilterPopover'
import { configTargetForSession } from './config-target'
import {
  SESSION_FILTER_MODES,
  sessionActivityGroups,
  sessionFocusView,
  cwdLabel,
  filterByCwd,
  filterDrafts,
  filterSessionsByMachine,
  filterSessions,
  matchesSessionFilter,
  sessionFilterMode
} from './session-filter'

const NOW = new Date(2026, 2, 15, 15, 30).getTime()
const HOUR_MS = 60 * 60 * 1000
const ago = (hours) => NOW - hours * 60 * 60 * 1000
const session = (id, hours, extra = {}) => ({ id, updatedAtMs: ago(hours), ...extra })

describe('侧栏会话筛选', () => {
  it('用真实行状态分别统计会话与草稿，空闲项不计数', () => {
    const rows = ['awaiting', 'running', 'unread', 'error', null].map((state, i) => ({ id: i, state }))
    const draft = { id: 'a', state: 'running' }
    const state = (row) => row.state
    const groups = sessionActivityGroups(rows, [draft], state, state)
    expect(groups.running).toEqual({ sessions: [rows[1]], drafts: [draft] })
    expect(groups.awaiting.sessions).toEqual([rows[0]])
    expect(groups.unread.sessions).toEqual([rows[2]])
    expect(groups.error.sessions).toEqual([rows[3]])
    expect(Object.values(groups).flatMap((group) => group.sessions)).toHaveLength(4)
  })
  const source = readFileSync(new URL('./SessionTree.jsx', import.meta.url), 'utf8')
  const app = readFileSync(new URL('./App.jsx', import.meta.url), 'utf8')
  const picker = readFileSync(new URL('./SessionFilterPopover.jsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../assets/session-tree.css', import.meta.url), 'utf8')
  const panel = picker.slice(
    picker.indexOf('className="session-filter-card-head"'),
    picker.indexOf('return (\n    <>')
  )

  it('4h 与 12h 始终一键可达，长时间窗在更多菜单上回显，只有一个选中项', () => {
    for (const value of ['all', '4h', '12h', '24h', '3d', '7d', '30d']) {
      const html = renderToStaticMarkup(createElement(SessionTimeRange, { value, onChange: () => {} }))
      expect(html).toContain('aria-label="时间范围"')
      expect(html).toContain('>4h</button>')
      expect(html).toContain('>12h</button>')
      expect(html.match(/aria-pressed="true"/g)).toHaveLength(1)
      expect(html.match(/<button[^>]*aria-pressed="true"[^>]*>([^<]+)/)?.[1]).toBe(value === 'all' ? '全部' : value)
      expect(html).toContain('mica-selection-rail')
    }
  })

  it('任务跨时间窗、项目内去重，历史与未读按窗口变化，已完成项回到历史', () => {
    const state = (row) => row.state
    const rows = [
      session('waiting', 8, { cwd: '/a', state: 'awaiting' }),
      session('live', 1, { cwd: '/a', state: 'running' }),
      session('past', 7, { cwd: '/a', state: 'unread' }),
      session('new', 2, { cwd: '/a' }),
      session('elsewhere', 3, { cwd: '/b', state: 'awaiting' })
    ]
    const drafts = [{ id: 'editing', cwd: '/a' }, { id: 'pending', state: 'running', cwd: '/a' }]
    const focus = (mode) => sessionFocusView({
      sessions: rows, drafts, cwd: '/a', mode, now: NOW, sessionState: state, draftState: state
    })
    const short = focus('4h')
    const long = focus('12h')
    expect(short.tasks).toEqual([rows[0], rows[1]])
    expect(short.groups.awaiting.sessions).toEqual([rows[0]])
    expect(long.tasks).toEqual(short.tasks)
    expect(short.history).toEqual([rows[3]])
    expect(short.groups.unread.sessions).toEqual([])
    expect(long.groups.unread.sessions).toEqual([rows[2]])
    expect(long.history).toEqual([rows[2], rows[3]])
    expect(short.taskDrafts).toEqual([drafts[1]])
    expect(short.historyDrafts).toEqual([drafts[0]])
    rows[1].state = null
    expect(focus('4h').history).toEqual([rows[1], rows[3]])
  })

  it('搜索沿用时间档与机器筛选，并在计数提示里说明时间窗口', () => {
    expect(source).toContain('sessions: visibleSessions')
    expect(source).toContain('sinceMs: searchSinceMs')
    expect(source).toContain('仅搜索最近 ${sessionFilterMode(filterMode).label}内更新过的会话')
  })

  it('搜索范围与时间栏共用移动指示器，横排只改变选中态', () => {
    expect(source).toContain('<SelectionRail value={scopeId}')
    expect(source).toContain('<SessionTimeRange value={filterMode}')
    expect(css).toMatch(/\.session-time-range > button,\s*\.session-search-scope-option\s*\{[^}]*flex:\s*1 1 0/)
  })

  it('漏斗弹层保留机器和项目筛选', () => {
    expect(panel).toContain('session-filter-card-head')
    expect(picker).toContain('data-session-filter-card')
    expect(panel).toContain('aria-label="项目"')
    expect(panel).toContain('aria-label="机器"')
    expect(panel).toContain("label: '全部机器'")
    expect(panel).toContain('value: NEW_MACHINE_OPTION')
  })

  it('悬停展开，开合状态不写进 ui-state', () => {
    // 指针路过侧栏顶部时不该先点一下才看得到筛选项；也不能把它塞进持久化状态——
    // 每次悬停都让整棵树重渲染、还往宿主广播一次。
    expect(picker).toContain('onMouseEnter={isMobile ? undefined : openPanel}')
    expect(picker).toContain('onMouseLeave={isMobile ? undefined : scheduleClose}')
    expect(picker).toContain('aria-expanded={open}')
    expect(picker).not.toContain('filterOpen')
    expect(source).not.toContain('filterOpen')
    expect(source).toContain('<SessionFilterPopover')
  })

  it('筛选面板贴着侧栏右边展开并与按钮顶部对齐', () => {
    expect(picker).toContain('<SidebarCardPopover')
    expect(picker).toContain('anchorRef={anchorRef}')
    expect(picker).not.toContain('position="br"')
  })

  it('两个下拉挂在面板节点里，指针移进下拉不会把面板收掉', () => {
    expect(picker).toContain('getPopupContainer={popupContainer}')
    expect(css).toMatch(/\.session-filter-card\s*\{[^}]*position:\s*relative/)
  })

  it('移动筛选按抽屉里搜索栏的宽度展开，不被抽屉左缘截断', () => {
    expect(css).toMatch(/\[data-mobile\] \.session-search-bar\s*\{[^}]*position: relative/)
    expect(css).toMatch(/\[data-mobile\] \.session-filter-anchor\s*\{[^}]*position: static/)
    expect(css).toMatch(/\.session-filter-card-mobile\s*\{[^}]*width: min\(360px, 100%\)/)
  })

  it('下拉弹层不会被卡片外层的滚动裁切切掉', () => {
    // 弹层绝对定位在卡片节点里，卡片的溢出必须交给它自己：外层一旦 overflow-y-auto，
    // 弹层就在卡片边框处被切掉，只剩头几条选项。
    expect(picker).toContain('scroll={false}')
    expect(readFileSync(new URL('./PluginEntries.jsx', import.meta.url), 'utf8')).toContain(
      "scroll ? 'overflow-y-auto' : 'overflow-visible'"
    )
  })

  it('字段不把 Arco Select 包进 label，避免点击被转发、下拉刚展开就收起', () => {
    expect(panel).not.toMatch(/<label/)
    expect(panel).toMatch(/className="session-filter-field"/)
  })

  it('使用与运行电脑弹窗一致的不透明卡片表面', () => {
    const layout = css.match(/\.session-filter-card\s*\{([^}]*)\}/)?.[1]
    expect(layout).toBeDefined()
    expect(layout).toMatch(/background:\s*var\(--color-panel\)/)
    expect(layout).toMatch(/border:\s*1px solid var\(--color-line\)/)
    expect(css).toContain('width: min(360px, calc(100vw - 20px))')
  })

  it('其他机器创建的会话只有一层淡色背景，不画侧边高亮', () => {
    expect(css).toMatch(/\[data-session-source\]\s*\{[^}]*--session-source-accent:/)
    expect(css).toMatch(/\[data-session-source\]\s*\{[^}]*background:\s*color-mix\(in oklab, var\(--session-source-accent\) 6%/)
    expect(css).not.toContain('box-shadow: inset 2px 0 0')
    expect(css).not.toContain('background-image: linear-gradient')
    expect(source).toContain('data-session-source')
  })

  it('机器是独立下拉：全部、机器清单和新建入口不与时间档混在一起', () => {
    expect(panel).toContain('chooseMachineOption(value')
    expect(picker).toContain("onMachineChange?.(value || 'all')")
    expect(source).toContain("machineFilter !== 'all'")
    expect(source).toContain('onMachineChange={(machineId) =>')
  })

  it('登记新电脑先关掉筛选浮层，再打开 mica-server 设置', () => {
    const calls = []
    expect(
      chooseMachineOption(NEW_MACHINE_OPTION, {
        close: () => calls.push('close'),
        onNewMachine: () => calls.push('mica-server'),
        onMachineChange: () => calls.push('machine')
      })
    ).toBe('new-machine')
    expect(calls).toEqual(['close', 'mica-server'])
    expect(app).toMatch(
      /onNewMachine=\{\(\) => \{\s*closeMobileDrawer\(\)\s*openConfigPage\('plugins', 'mica-server'\)\s*\}\}/
    )
  })

  it('远程会话不把 cwd 和本机能力目标传进配置页', () => {
    expect(
      configTargetForSession({
        activeNode: { id: 'draft-remote' },
        activeSessionRow: { id: 'remote-session', remoteSource: { machineId: 'didi-mac' } },
        activeSessionId: 'remote-session',
        activeChatCwd: '/Users/didi/project'
      })
    ).toEqual({ actionCwd: undefined, capabilityTarget: undefined })
    expect(
      configTargetForSession({
        activeNode: { id: 'draft-local' },
        activeSessionRow: { id: 'local-session' },
        activeSessionId: 'local-session',
        activeChatCwd: '/Users/qironglin/project'
      })
    ).toEqual({
      actionCwd: '/Users/qironglin/project',
      capabilityTarget: { id: 'draft-local', sessionId: 'local-session' }
    })
  })

  it('漏斗只提示机器和项目，面板保留所有条件摘要与一键重置', () => {
    expect(source).toContain(
      "const filterActive = filterMode !== 'all' || machineFilter !== 'all' || !!cwdFilter"
    )
    expect(picker).toContain("data-filter-active={machineId !== 'all' || !!cwdFilter}")
    expect(panel).toContain('session-filter-reset')
    expect(panel).toContain('disabled={!filterActive}')
    expect(panel).toContain('onClick={onReset}')
    expect(source).toContain('onReset={clearFilters}')
    expect(source).toContain('machineFilter: DEFAULT_SESSION_TREE_UI_STATE.machineFilter')
  })
})

describe('sessionFilterMode', () => {
  it('档位与搜索共用同一组：全部 / 4 小时 / 12 小时 / 24 小时 / 3 天 / 7 天', () => {
    expect(SESSION_FILTER_MODES.map((mode) => mode.id)).toEqual([
      'all',
      '4h',
      '12h',
      '24h',
      '3d',
      '7d',
      '30d'
    ])
    expect(SESSION_FILTER_MODES.map((mode) => mode.label)).toEqual([
      '全部',
      '4 小时',
      '12 小时',
      '24 小时',
      '3 天',
      '7 天',
      '30 天'
    ])
    expect(sessionFilterMode('nope').id).toBe('all')
  })
})

describe('matchesSessionFilter', () => {
  it('是滚动窗口，跨过日界的昨天也算', () => {
    expect(matchesSessionFilter(session('a', 1), '24h', { now: NOW })).toBe(true)
    expect(matchesSessionFilter(session('b', 23.5), '24h', { now: NOW })).toBe(true)
    expect(matchesSessionFilter(session('c', 25), '24h', { now: NOW })).toBe(false)
  })

  it('每一档只看自己那个窗口', () => {
    expect(matchesSessionFilter(session('a', 30), '24h', { now: NOW })).toBe(false)
    expect(matchesSessionFilter(session('a', 30), '3d', { now: NOW })).toBe(true)
    expect(matchesSessionFilter(session('a', 80), '3d', { now: NOW })).toBe(false)
    expect(matchesSessionFilter(session('a', 80), '7d', { now: NOW })).toBe(true)
    expect(matchesSessionFilter(session('a', 200), '7d', { now: NOW })).toBe(false)
    expect(matchesSessionFilter(session('a', 200), '30d', { now: NOW })).toBe(true)
    expect(matchesSessionFilter(session('a', 800), '30d', { now: NOW })).toBe(false)
  })

  it('时间戳缺失或非法一律不算最近', () => {
    expect(matchesSessionFilter({ id: 'x' }, '24h', { now: NOW })).toBe(false)
    expect(matchesSessionFilter({ id: 'x', updatedAtMs: 0 }, '24h', { now: NOW })).toBe(false)
  })

  it('全部不过滤任何一条', () => {
    expect(matchesSessionFilter({ id: 'x' }, 'all', { now: NOW })).toBe(true)
  })

  it('窗口的边界取 ≤', () => {
    expect(
      matchesSessionFilter({ id: 'x', updatedAtMs: NOW - 24 * HOUR_MS }, '24h', {
        now: NOW
      })
    ).toBe(true)
    expect(
      matchesSessionFilter({ id: 'x', updatedAtMs: NOW - 30 * 24 * HOUR_MS }, '30d', {
        now: NOW
      })
    ).toBe(true)
  })
})

describe('filterSessions', () => {
  const list = [
    session('recent', 2, { state: 'running' }),
    session('morning', 6),
    session('afternoon', 10),
    session('yesterday', 23.5),
    session('old', 30)
  ]

  it('全部原样返回同一个数组', () => {
    expect(filterSessions(list, 'all', { now: NOW })).toBe(list)
  })

  it('每一档只留窗口内的会话', () => {
    const ids = (modeId) => filterSessions(list, modeId, { now: NOW }).map((item) => item.id)
    expect(ids('24h')).toEqual(['recent', 'morning', 'afternoon', 'yesterday'])
    expect(ids('3d')).toEqual(['recent', 'morning', 'afternoon', 'yesterday', 'old'])
    // 认不出的档位落到「全部」，不会因为一个坏值就把列表清空。
    expect(ids('nope')).toEqual(['recent', 'morning', 'afternoon', 'yesterday', 'old'])
  })

  it('不是数组时交出空数组', () => {
    expect(filterSessions(null, '24h', { now: NOW })).toEqual([])
  })
})

describe('filterSessionsByMachine', () => {
  const local = { id: 'local' }
  const old = { id: 'old' } // 缺创建机器的老会话算本机
  const remote = { id: 'remote', remoteSource: { machineId: 'other', hue: 120 } }

  it('选本机时只留本机写下的会话，缺来源的老会话照常留着', () => {
    expect(
      filterSessionsByMachine([local, remote, old], 'local-id', 'local-id').map((item) => item.id)
    ).toEqual(['local', 'old'])
  })

  it('全部机器原样返回同一个数组', () => {
    const list = [local, old]
    expect(filterSessionsByMachine(list, 'all', 'local-id')).toBe(list)
    expect(filterSessionsByMachine(null, 'all', 'local-id')).toEqual([])
  })

  it('选另一台机器时只留它的会话', () => {
    expect(filterSessionsByMachine([local, remote, old], 'other', 'local-id')).toEqual([remote])
  })

  it('和时间档叠加：外机会话不会因为「刚更新过」就留在 24 小时里', () => {
    const list = filterSessionsByMachine(
      [
        session('local', 2),
        session('remote', 1, { remoteSource: { machineId: 'other', hue: 120 } }),
        session('old', 30)
      ],
      'local-id',
      'local-id'
    )
    expect(filterSessions(list, '24h', { now: NOW }).map((item) => item.id)).toEqual(['local'])
    expect(filterSessions(list, 'all', { now: NOW }).map((item) => item.id)).toEqual([
      'local',
      'old'
    ])
  })
})

describe('filterDrafts', () => {
  const drafts = [
    { id: 'd1', text: '新对话' },
    { id: 'd2', text: '新对话 2' }
  ]

  it('新对话没有时间戳，任何时间窗口里都留着', () => {
    for (const modeId of ['12h', '24h', '3d', '7d']) {
      expect(filterDrafts(drafts, modeId).map((node) => node.id)).toEqual(['d1', 'd2'])
    }
  })

  it('「全部」档不重复交出来（那时列表是分区树，草稿在 Recent 里）', () => {
    expect(filterDrafts(drafts, 'all')).toEqual([])
  })

  it('不是数组时交出空数组', () => {
    expect(filterDrafts(null, '24h')).toEqual([])
  })
})

describe('filterByCwd', () => {
  const list = [{ id: 'a', cwd: '/work/mica-code' }, { id: 'b', cwd: '/work/sass' }, { id: 'c' }]

  it('空值原样返回同一个数组，选了目录只留它下面的', () => {
    expect(filterByCwd(list, '')).toBe(list)
    expect(filterByCwd(list, '/work/mica-code').map((item) => item.id)).toEqual(['a'])
  })

  it('不是数组时交出空数组', () => {
    expect(filterByCwd(null, '/work/mica-code')).toEqual([])
  })
})

describe('cwdLabel', () => {
  it('取最后一段，兼容尾斜杠与反斜杠', () => {
    expect(cwdLabel('/Users/me/mica-code')).toBe('mica-code')
    expect(cwdLabel('/Users/me/mica-code/')).toBe('mica-code')
    expect(cwdLabel('C:\\work\\sass')).toBe('sass')
    expect(cwdLabel('')).toBe('')
  })
})
