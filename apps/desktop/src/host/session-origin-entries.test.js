import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as electron from '../server/electron-shim.js'

/**
 * 归属守卫在运行入口上的行为：同步来的只读副本不能在本机被当成会话跑起来。
 *
 * 整份用例不启动 app-server，也不碰真实 `~/.mica`：拒绝一侧守卫在起进程之前就返回了；
 * 放行一侧用空消息触发「消息内容为空」——那条检查排在守卫之后、spawn 之前，能证明守卫
 * 已经放行却不会拉起任何进程。除了 electron 替身之外不 mock 任何本地模块：`mock.module`
 * 会污染同进程里的其它测试文件。
 */

const LOCAL = '11111111-1111-4111-8111-111111111111'
const REMOTE = '22222222-2222-4222-8222-222222222222'
const EMPTY_PROMPT = '消息内容为空'

mock.module('electron', () => electron)
// 用带查询串的地址拿一份自己的 chat.js 实例：共用的那份 './chat.js' 可能已经被别的测试
// 文件（带着它们自己的 mock）先导入过了，而 `mock.module` 只影响之后导入的模块。文件名
// 排在 chat-restore.test.js 之后也是同一个原因——它假定自己是第一个导入 chat.js 的文件。
const { registerChatIpc, disposeAllChatRuns, resolveCommitTarget } = await import(
  './chat.js?session-origin-entries'
)
registerChatIpc()
// 侧栏那组会话动作（删除 / 改层级 / 置顶）也归这里管：它们和 chat:* 共用同一套归属判定，
// 放到一起才知道「哪几个入口被禁、哪几个本机元数据照常」。
const { registerStatsIpc } = await import('./stats.js?session-origin-entries')
registerStatsIpc()

const invoke = electron.invokeChannel

let home
const previousHome = process.env.MICA_HOME
const previousUserData = process.env.MICA_DESKTOP_USER_DATA

function writeSession(id, fields = {}) {
  const { snapshot, ...rest } = fields
  writeFileSync(
    join(home, 'sessions', `${id}.json`),
    JSON.stringify(
      {
        version: 1,
        id,
        title: id,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        cwd: join(home, 'project'),
        turnState: 'completed',
        ...rest,
        snapshot: { conversationMessages: [], messages: [], usageHistory: [], ...snapshot }
      },
      null,
      2
    )
  )
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-chat-foreign-'))
  process.env.MICA_HOME = home
  // pin / 项目分组 / 排序 / 循环都落在 userData：指到临时目录，别碰真实的那一份。
  process.env.MICA_DESKTOP_USER_DATA = join(home, 'user-data')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(
    join(home, 'machine.json'),
    JSON.stringify({ version: 1, id: LOCAL, name: 'this mac', createdAt: '2026-01-01T00:00:00.000Z' })
  )
  writeSession('theirs', { originMachineId: REMOTE })
  writeSession('mine', { originMachineId: LOCAL })
  writeSession('legacy')
})

afterEach(() => {
  disposeAllChatRuns()
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousUserData === undefined) delete process.env.MICA_DESKTOP_USER_DATA
  else process.env.MICA_DESKTOP_USER_DATA = previousUserData
  rmSync(home, { recursive: true, force: true })
})

it('refuses to start a turn on a synced read-only copy and says where to continue', async () => {
  const result = await invoke('chat:start', { id: 'tab', sessionId: 'theirs', prompt: 'hello' })
  expect(result).toMatchObject({ ok: false, code: 'foreign-session', originMachineId: REMOTE })
  expect(result.error).toContain('只读副本')
  expect(result.error).toContain('工作区')
  // 守卫排在「消息内容为空」之前：连空消息都轮不到校验就被挡下。
  expect(await invoke('chat:start', { id: 'tab', sessionId: 'theirs', prompt: '' })).toMatchObject({
    code: 'foreign-session'
  })
})

it('generates a local identity before deciding, instead of trusting a tagged snapshot', async () => {
  // machine.json 缺失：先补一个身份再比，补出来的 id 不是 REMOTE，副本仍然被拒。
  rmSync(join(home, 'machine.json'), { force: true })
  const result = await invoke('chat:start', { id: 'tab', sessionId: 'theirs', prompt: 'hello' })
  expect(result).toMatchObject({ ok: false, code: 'foreign-session' })
  expect(existsSync(join(home, 'machine.json'))).toBe(true)
  // 同一台机器上，没有归属的旧会话仍然走原来的路径（不会因为缺身份文件被禁）。
  const legacy = await invoke('chat:start', { id: 'tab-legacy', sessionId: 'legacy', prompt: '' })
  expect(legacy).toEqual({ ok: false, error: EMPTY_PROMPT })
})

it('refuses local execution when the machine identity cannot be verified at all', async () => {
  rmSync(join(home, 'machine.json'), { force: true })
  mkdirSync(join(home, 'machine.json'))
  const result = await invoke('chat:start', { id: 'tab', sessionId: 'theirs', prompt: 'hello' })
  expect(result).toMatchObject({ ok: false, code: 'machine-identity-unverified' })
  expect(result.error).toContain('无法核对')

  const cwd = join(home, 'other-project')
  mkdirSync(cwd, { recursive: true })
  expect(await invoke('chat:set-cwd', { id: 'tab', sessionId: 'theirs', cwd })).toMatchObject({
    ok: false,
    code: 'machine-identity-unverified'
  })
})

it('still starts local sessions, including ones written before originMachineId', async () => {
  // 空消息：越过守卫后停在「消息内容为空」，说明归属规则没有挡住本机会话，也没有起进程。
  for (const sessionId of ['mine', 'legacy', null]) {
    const result = await invoke('chat:start', { id: `tab-${sessionId}`, sessionId, prompt: '' })
    expect(result).toEqual({ ok: false, error: EMPTY_PROMPT })
  }
})

it('refuses the run-panel / plugin session entry for a read-only copy', async () => {
  const warm = await invoke('chat:warm', { id: 'tab', sessionId: 'theirs' })
  expect(warm.ok).toBe(false)
  expect(warm.error).toContain('只读副本')

  const menu = await invoke('chat:session-menu-run', {
    pluginId: 'todo',
    action: 'open',
    sessionId: 'theirs'
  })
  expect(menu.ok).toBe(false)
  expect(menu.error).toContain('只读副本')
})

it('refuses to switch the working directory of a read-only copy', async () => {
  const target = join(home, 'other-project')
  mkdirSync(target, { recursive: true })
  const result = await invoke('chat:set-cwd', { id: 'tab', sessionId: 'theirs', cwd: target })
  expect(result).toMatchObject({ ok: false, code: 'foreign-session' })
  // 盘上的 cwd 没被改写：拒绝发生在任何写入之前。
  expect(JSON.parse(readFileSync(join(home, 'sessions', 'theirs.json'), 'utf8')).cwd).toBe(
    join(home, 'project')
  )
  // 本机会话照常能换目录。
  const mine = await invoke('chat:set-cwd', { id: 'tab-mine', sessionId: 'mine', cwd: target })
  expect(mine).toEqual({ ok: true, cwd: target, persisted: true })
})

it('refuses to compact a read-only copy', async () => {
  const result = await invoke('chat:compact', { sessionId: 'theirs', mode: 'model' })
  expect(result).toMatchObject({ ok: false, code: 'foreign-session' })
  expect(result.error).toContain('只读副本')
})

it('refuses to commit the working directory of a read-only copy', async () => {
  // 页面现在同时带页签 id 与真会话 id（以前只塞页签 id，宿主认不出会话）。commit 只跑
  // 本机 cwd 那个仓库，副本的 cwd 指向另一台电脑，必须在这里就停住。
  const result = await invoke('chat:commit', {
    commitId: 'commit-1',
    id: 'tab',
    sessionId: 'theirs',
    cwd: join(home, 'project')
  })
  expect(result).toMatchObject({ ok: false, code: 'foreign-session' })
  expect(result.error).toContain('只读副本')
})

it('refuses a commit payload from an old window instead of treating it as a draft', async () => {
  const cwd = join(home, 'project')
  // 旧窗口：只有页签 id 当 sessionId，没有 `id`。
  const noTabId = await invoke('chat:commit', { commitId: 'c-old', sessionId: 'tab-7', cwd })
  expect(noTabId.ok).toBe(false)
  expect(noTabId.error).toContain('刷新')
  // 新页面但字段缺失（不是 null，是整个没有）。
  const noField = await invoke('chat:commit', { commitId: 'c-nofield', id: 'tab-7', cwd })
  expect(noField.ok).toBe(false)
  expect(noField.error).toContain('刷新')
  // 申报了一条本机没有存档的会话：不猜、也不当草稿。
  const unknown = await invoke('chat:commit', {
    commitId: 'c-ghost',
    id: 'tab-7',
    sessionId: 'ghost',
    cwd
  })
  expect(unknown.ok).toBe(false)
  expect(unknown.error).toContain('找不到存档')
})

it('pins the commit to the session that owns the directory', async () => {
  // 会话文件里的 cwd 是 <home>/project：另一个目录的提交不认（旧菜单 / 换过会话）。
  const elsewhere = join(home, 'elsewhere')
  const mismatch = await invoke('chat:commit', {
    commitId: 'c-elsewhere',
    id: 'tab',
    sessionId: 'mine',
    cwd: elsewhere
  })
  expect(mismatch.ok).toBe(false)
  expect(mismatch.error).toContain('工作目录')
  // 宿主服务的是另一条会话时，按页面申报的那条提交一律拒绝。
  const conflict = resolveCommitTarget(
    { id: 'tab', sessionId: 'mine', cwd: join(home, 'project') },
    { run: { sessionId: 'legacy', cwd: join(home, 'project') } }
  )
  expect(conflict.error).toContain('另一条会话')
  // 草稿：还没有会话，没有「这条会话的目录」可对，用户挑的目录就是目标目录。
  expect(
    resolveCommitTarget(
      { id: 'draft-tab', sessionId: null, cwd: join(home, 'project') },
      { run: { sessionId: null, cwd: join(home, 'project') } }
    )
  ).toEqual({ sessionId: '', expectedCwd: join(home, 'project') })
})

it('refuses to rename a read-only copy, and still renames local sessions', async () => {
  // 重命名会改写会话文件，同步把它当成本地修改推回原机器；只读副本不改名。
  const foreign = await invoke('chat:rename-session', { sessionId: 'theirs', title: 'local alias' })
  expect(foreign).toMatchObject({ ok: false, code: 'foreign-session' })
  expect(JSON.parse(readFileSync(join(home, 'sessions', 'theirs.json'), 'utf8')).title).toBe('theirs')

  expect(await invoke('chat:rename-session', { sessionId: 'mine', title: 'my own' })).toEqual({
    ok: true,
    title: 'my own'
  })
})

it('refuses to leave a sync tombstone for a deleted read-only copy', async () => {
  // 同步把「本机文件不见了」推成墓碑，原机器上那条会话会跟着消失——这条删除必须在这里停住。
  // 渠道处理器是同步的，拒绝在调用点就抛出来（页面那边包成一次失败的 await）。
  expect(() => invoke('stats:delete-session', { sessionId: 'theirs' })).toThrow('只读副本')
  expect(existsSync(join(home, 'sessions', 'theirs.json'))).toBe(true)

  // 本机会话照常删除。
  await invoke('stats:delete-session', { sessionId: 'mine' })
  expect(existsSync(join(home, 'sessions', 'mine.json'))).toBe(false)
})

it('refuses to re-parent a read-only copy, and keeps local nesting working', async () => {
  // 改层级会整份重写会话文件；同步把它推回原机器。
  const foreign = await invoke('stats:set-session-parent', { sessionId: 'theirs', parentId: 'mine' })
  expect(foreign).toMatchObject({ ok: false })
  expect(foreign.error).toContain('只读副本')
  expect(readFileSync(join(home, 'sessions', 'theirs.json'), 'utf8')).not.toContain('parentSessionId')

  const local = await invoke('stats:set-session-parent', { sessionId: 'mine', parentId: 'legacy' })
  expect(local.ok).toBe(true)
  expect(JSON.parse(readFileSync(join(home, 'sessions', 'mine.json'), 'utf8')).parentSessionId).toBe(
    'legacy'
  )
})

it('refuses to schedule or resume a loop for a read-only copy', async () => {
  // 升级前留下的调度（挂在只读副本上）：让宿主把它当自己的数据读回来。
  const userData = process.env.MICA_DESKTOP_USER_DATA
  mkdirSync(userData, { recursive: true })
  writeFileSync(
    join(userData, 'loops.json'),
    JSON.stringify({
      version: 1,
      loops: [
        {
          nodeId: 'node-theirs',
          sessionId: 'theirs',
          cwd: join(home, 'project'),
          intervalMs: 60_000,
          task: 'keep going',
          status: 'paused'
        }
      ]
    })
  )
  // 用独立实例：它的调度缓存是模块级的，不能和别的测试文件共用同一份。
  const { registerLoopIpc } = await import('./loops.js?session-origin-entries')
  registerLoopIpc()

  const start = await invoke('loops:start', {
    nodeId: 'node-new',
    sessionId: 'theirs',
    cwd: join(home, 'project'),
    intervalMs: 60_000,
    task: 'x'
  })
  expect(start.ok).toBe(false)
  expect(start.error).toContain('只读副本')

  const resume = await invoke('loops:set-status', { nodeId: 'node-theirs', status: 'active' })
  expect(resume.ok).toBe(false)
  expect(resume.error).toContain('只读副本')
  // 两条都没写进调度：文件里仍是那条暂停的。
  const stored = JSON.parse(readFileSync(join(userData, 'loops.json'), 'utf8'))
  expect(stored.loops.map((loop) => loop.nodeId)).toEqual(['node-theirs'])
  expect(stored.loops[0].status).toBe('paused')

  // 本机会话照常能建循环（这个实例没有执行器，首轮只记一条「执行器不可用」）。
  const local = await invoke('loops:start', {
    nodeId: 'node-local',
    sessionId: 'mine',
    cwd: join(home, 'project'),
    intervalMs: 60_000,
    task: 'x'
  })
  expect(local.ok).toBe(true)
})

it('still lets the sidebar pin and file a read-only copy locally', async () => {
  // 置顶 / 分组 / 排序写的是本机索引（userData），不会回推到原机器，不该跟着被禁。
  const pinned = await invoke('stats:move-session', { sessionId: 'theirs', section: 'pinned' })
  expect(pinned.pins.theirs).toBeTruthy()
  expect(existsSync(join(home, 'sessions', 'theirs.json'))).toBe(true)
})

it('keeps viewing a read-only copy (history, meta, restore) working', async () => {
  writeSession('theirs', {
    originMachineId: REMOTE,
    snapshot: {
      providerId: 'provider',
      model: 'model',
      conversationMessages: [{ role: 'user', content: 'from the other machine' }],
      messages: [],
      usageHistory: []
    }
  })
  expect(await invoke('chat:history', { sessionId: 'theirs' })).toMatchObject([
    { role: 'user', text: 'from the other machine' }
  ])
  const restored = await invoke('chat:restore', { id: 'tab', sessionId: 'theirs' })
  expect(restored.page.rows).toMatchObject([{ role: 'user', text: 'from the other machine' }])
  expect(restored.state.running).toBe(false)
})

it('forks a read-only copy into a local session owned by this machine', async () => {
  const fork = await invoke('chat:fork', { sessionId: 'theirs' })
  expect(fork.cwd).toBe(join(home, 'project'))
  const forked = JSON.parse(readFileSync(join(home, 'sessions', `${fork.id}.json`), 'utf8'))
  // 副本是本机新建的：归属改成本机，否则它在本机会永远打不开（见 session-origin.js）。
  expect(forked.originMachineId).toBe(LOCAL)
  expect(forked.parentSessionId).toBe('theirs')
})
