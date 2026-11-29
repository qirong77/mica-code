import { describe, expect, it } from 'vitest';
import {
  REMOTE_ACTION_IDS,
  REMOTE_POLL_BUSY_MS,
  REMOTE_POLL_HIDDEN_MS,
  REMOTE_POLL_IDLE_MS,
  createRemoteGate,
  isRemoteCompactAction,
  newRequestId,
  remoteActionBlock,
  remoteActionItems,
  remoteActionLabel,
  remoteActionRequest,
  remoteActionTarget,
  remoteActionsOf,
  remoteAskForDock,
  remoteAwaitingConfirmation,
  remoteCatalogError,
  remoteDeviceRows,
  remoteDraftKey,
  remoteOperation,
  remoteOperationActive,
  remoteOperationLine,
  remoteOperationText,
  remoteOperationTone,
  remoteMaintenance,
  remotePollDelay,
  readRemoteDrafts,
  remoteRecentsFor,
  remoteRouteMismatch,
  remoteRouteFromSearch,
  remoteRouteTarget,
  remoteRows,
  remoteSearchFor,
  remoteSendBlock,
  remoteShortPath,
  remoteStatusFitsRoute,
  remoteStatusText,
  remoteTargetLabel,
  remoteTurnRequestId,
  writeRemoteDraft,
  REMOTE_DRAFT_STORAGE,
  sameRemoteTarget,
} from './remote-workspace.js';

/**
 * 远程工作区界面的判定都在这一层：哪一行、能不能发、这句话属于哪条会话、节奏多快。
 * 契约来自对端（`remote-workspaces.js` 的 `view()`）与 `remote-conversations.js` 的快照，
 * 这里逐条钉住，界面本身不再重新解释一遍。
 */

const status = (patch = {}) => ({
  conversationId: 'c-1',
  deviceId: 'd-1',
  deviceName: 'office-mac',
  cwd: '/Users/me/work',
  title: '修一个空指针',
  sessionId: 's-1',
  peerOnline: true,
  ready: true,
  pending: null,
  awaitingConfirmation: false,
  ask: null,
  events: [],
  error: '',
  ...patch,
});

describe('迟到回包', () => {
  it('只认最晚发出的那一次：先发出、后到达的不能盖掉新状态', () => {
    const gate = createRemoteGate();
    const first = gate.begin();
    const second = gate.begin();
    expect(gate.accept(second, status({ error: '新状态' }), 'c-1')).toBe(true);
    expect(gate.accept(first, status({ error: '旧状态' }), 'c-1')).toBe(false);
  });

  it('换了会话之后，上一条整份丢掉', () => {
    const gate = createRemoteGate();
    expect(gate.accept(gate.begin(), status({ conversationId: 'c-old' }), 'c-new')).toBe(false);
  });

  it('没有 conversationId 的回包（例如新建失败）仍按序号落地', () => {
    const gate = createRemoteGate();
    expect(gate.accept(gate.begin(), { error: '打不开' }, 'c-1')).toBe(true);
  });

  it('换了目录 / 机器也算另一条：同一份状态不许落到当前路由上', () => {
    const route = { conversationId: 'c-1', deviceId: 'd-1', cwd: '/Users/me/work' };
    const gate = createRemoteGate();
    expect(gate.accept(gate.begin(), status({ cwd: '/srv/other' }), route)).toBe(false);
    expect(gate.accept(gate.begin(), status({ deviceId: 'd-9' }), route)).toBe(false);
    // 退回目录选择：带会话 id 的状态一律不认
    expect(gate.accept(gate.begin(), status(), { conversationId: '' })).toBe(false);
    expect(gate.accept(gate.begin(), status(), route)).toBe(true);
  });
});

describe('目标三件：会话 + 电脑 + 目录', () => {
  const route = { view: 'remote', conversationId: 'c-1', deviceId: 'd-1', cwd: '/Users/me/work' };

  it('缺一件就是 null：缺的深链要人重新选，不靠猜补一个', () => {
    expect(remoteRouteTarget(route)).toEqual({ conversationId: 'c-1', deviceId: 'd-1', cwd: '/Users/me/work' });
    expect(remoteRouteTarget({ view: 'remote', conversationId: 'c-1' })).toBeNull();
    expect(remoteRouteTarget({ conversationId: 'c-1', deviceId: 'd-1', cwd: '  ' })).toBeNull();
    expect(remoteRouteTarget(null)).toBeNull();
    expect(remoteRouteTarget({ conversationId: ' c-1 ', deviceId: ' d-1 ', cwd: ' /x ' })).toEqual({
      conversationId: 'c-1',
      deviceId: 'd-1',
      cwd: '/x',
    });
  });

  it('两份目标逐项比：换会话、换电脑、换目录都不算同一条', () => {
    const target = remoteRouteTarget(route)!;
    expect(sameRemoteTarget(target, { ...target })).toBe(true);
    expect(sameRemoteTarget(target, { ...target, cwd: '/elsewhere' })).toBe(false);
    expect(sameRemoteTarget(target, { ...target, deviceId: 'd-2' })).toBe(false);
    expect(sameRemoteTarget(target, { ...target, conversationId: 'c-2' })).toBe(false);
    expect(sameRemoteTarget(target, null)).toBe(false);
  });

  it('状态对不上的那一个字段能说清楚（同 id 换了目录是最要紧的那种）', () => {
    expect(remoteRouteMismatch(status(), route)).toBeNull();
    expect(remoteRouteMismatch(status({ cwd: '/srv/other' }), route)).toEqual({
      field: 'cwd',
      expected: '/Users/me/work',
      actual: '/srv/other',
    });
    expect(remoteRouteMismatch(status({ deviceId: 'd-9' }), route)).toMatchObject({ field: 'deviceId' });
    expect(remoteRouteMismatch(status({ conversationId: 'c-9' }), route)).toMatchObject({ field: 'conversationId' });
    // 回到目录选择面：任何会话状态都不属于它
    expect(remoteRouteMismatch(status(), { conversationId: '' })).toMatchObject({ field: 'conversationId' });
    // 没有会话标识的整份失败不属于任何一条；状态里缺的字段不比
    expect(remoteRouteMismatch({ error: '打不开' }, route)).toBeNull();
    expect(remoteRouteMismatch({ conversationId: 'c-1' }, route)).toBeNull();
    // 只给 conversationId 的老调用点只比这一个
    expect(remoteRouteMismatch(status({ cwd: '/srv/other' }), 'c-1')).toBeNull();
    expect(remoteRouteMismatch(status({ cwd: '/srv/other' }), 'c-9')).toMatchObject({ field: 'conversationId' });
  });

  it('`remoteStatusFitsRoute` 就是上面那条判定的布尔版本', () => {
    expect(remoteStatusFitsRoute(status(), route)).toBe(true);
    expect(remoteStatusFitsRoute(status({ cwd: '/srv/other' }), route)).toBe(false);
    expect(remoteStatusFitsRoute(null, route)).toBe(false);
  });
});

describe('事件快照 → 对话行', () => {
  it('seq 是对端的字符串，原样当键：同一行原地更新，不是两条消息', () => {
    const rows = remoteRows([
      { seq: 'r-1:user', payload: { kind: 'turn.local', requestId: 'r-1', text: '帮我看看构建' } },
      {
        seq: 'r-1:m-1',
        payload: { kind: 'turn.event', requestId: 'r-1', event: { type: 'item.updated', item: { id: 'm-1', type: 'agent_message', text: '我看' } } },
      },
      {
        seq: 'r-1:m-1',
        payload: { kind: 'turn.event', requestId: 'r-1', event: { type: 'item.updated', item: { id: 'm-1', type: 'agent_message', text: '我看了一下日志' } } },
      },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'user', text: '帮我看看构建' });
    expect(rows[1]).toMatchObject({ kind: 'agent', text: '我看了一下日志' });
  });

  it('每份快照独立成画：上一份里有、这一份里没有的行就是没有了（对端会重写历史）', () => {
    const first = remoteRows([
      { seq: 'a', payload: { kind: 'turn.local', requestId: 'r-1', text: '第一句' } },
      { seq: 'r-1:done', payload: { kind: 'turn.done', requestId: 'r-1', status: 'ok' } },
    ]);
    const rewritten = remoteRows([
      { seq: 'history-0', payload: { kind: 'turn.local', requestId: 'history-0', text: '第一句' } },
    ]);
    expect(first.map((row) => row.kind)).toEqual(['user', 'done']);
    expect(rewritten.map((row) => row.kind)).toEqual(['user']);
    expect(rewritten[0].text).toBe('第一句');
  });

  it('命令、失败、中止、thinking 各画成自己的行', () => {
    const rows = remoteRows([
      {
        seq: 'r-1:cmd',
        payload: {
          kind: 'turn.event',
          requestId: 'r-1',
          event: { type: 'item.completed', item: { id: 'cmd', type: 'command_execution', command: 'bun test', status: 'completed', exit_code: 0 } },
        },
      },
      {
        seq: 'r-1:think',
        payload: { kind: 'turn.event', requestId: 'r-1', event: { type: 'item.updated', item: { id: 'think', type: 'reasoning', text: '先看日志' } } },
      },
      { seq: 'r-1:fail', payload: { kind: 'turn.done', requestId: 'r-1', status: 'error', error: '执行端进程已退出' } },
      { seq: 'r-2:abort', payload: { kind: 'turn.done', requestId: 'r-2', status: 'aborted' } },
    ]);
    expect(rows.map((row) => row.kind)).toEqual(['command', 'reasoning', 'error', 'done']);
    expect(rows[0].sub).toContain('退出码 0');
    expect(rows[2].text).toBe('执行端进程已退出');
    expect(rows[3].text).toBe('已中止');
  });

  it('hello 与坏帧不画出来', () => {
    expect(remoteRows([{ seq: 'hello', payload: { kind: 'hello' } }, { seq: 'x' }, null])).toEqual([]);
  });
});

describe('能不能发', () => {
  it('在线且就绪才能发，其余各给一句为什么', () => {
    expect(remoteSendBlock(status())).toBe('');
    expect(remoteSendBlock(status({ peerOnline: false }))).toContain('不在线');
    expect(remoteSendBlock(status({ ready: false }))).toContain('准备');
    expect(remoteSendBlock(status({ pending: 'r-9' }))).toContain('还在跑');
    expect(remoteSendBlock(status({ error: '执行端未授权这个工作区' }))).toBe('执行端未授权这个工作区');
    expect(remoteSendBlock(null)).toContain('还没连上');
  });

  it('等执行端确认时先说的就是这件事（那时 pending 也是它）', () => {
    const awaiting = status({ pending: 'r-1', awaitingConfirmation: true });
    expect(remoteAwaitingConfirmation(awaiting)).toBe(true);
    expect(remoteSendBlock(awaiting)).toContain('等那台电脑确认');
    expect(remoteAwaitingConfirmation(status())).toBe(false);
  });

  it('中止 / 回答 / 正在编辑都用 status.pending 这个轮次 id', () => {
    expect(remoteTurnRequestId(status({ pending: 'r-1' }))).toBe('r-1');
    expect(remoteTurnRequestId(status({ ask: { id: 'a-1' } }))).toBe('');
    expect(remoteTurnRequestId(null)).toBe('');
  });
});

describe('轮询节奏', () => {
  it('有人在等就快，闲着就慢，看不见最慢', () => {
    expect(remotePollDelay(status())).toBe(REMOTE_POLL_IDLE_MS);
    expect(remotePollDelay(status({ pending: 'r-1' }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status({ ask: { id: 'a' } }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status({ awaitingConfirmation: true }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status({ ready: false }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status(), true)).toBe(REMOTE_POLL_HIDDEN_MS);
    expect(remotePollDelay(null)).toBe(REMOTE_POLL_BUSY_MS);
  });
});

describe('设备、目录与最近对话', () => {
  const payload = {
    devices: [
      { deviceId: 'd-1', name: 'office-mac', online: true },
      { deviceId: 'd-2', name: 'home-pc', online: false },
      { deviceId: 'd-3', name: 'lab', online: true, workspaces: ['/srv/x'] },
    ],
    paired: [{ deviceId: 'd-1', name: 'office-mac', workspaces: ['/Users/me/work', '/tmp'] }],
    recent: [
      { conversationId: 'c-1', deviceId: 'd-1', deviceName: 'office-mac', cwd: '/Users/me/work', title: '修一个空指针' },
      { conversationId: 'c-2', deviceId: 'd-1', deviceName: 'office-mac', cwd: '/tmp', title: '别的目录' },
      { conversationId: 'c-3', deviceId: 'd-2', deviceName: 'home-pc', cwd: '/tmp', title: '另一台' },
    ],
    serving: { workspaces: ['/Users/me/work'], peers: [] },
    error: '',
  };

  it('配过对的排前面，没配对的仍在列表里（给配对入口）', () => {
    const rows = remoteDeviceRows(payload);
    expect(rows.map((row) => row.deviceId)).toEqual(['d-1', 'd-3', 'd-2']);
    expect(rows[0]).toMatchObject({ paired: true, online: true, workspaces: ['/Users/me/work', '/tmp'] });
    expect(rows[1]).toMatchObject({ paired: false, online: true, workspaces: [] });
  });

  it('空载荷不炸', () => {
    expect(remoteDeviceRows(null)).toEqual([]);
    expect(remoteDeviceRows({})).toEqual([]);
  });

  it('最近对话默认全给（设备离线也要能把会话找回来），也能按电脑 / 目录筛', () => {
    expect(remoteRecentsFor(payload.recent).map((row) => row.conversationId)).toEqual(['c-1', 'c-2', 'c-3']);
    expect(remoteRecentsFor(payload.recent, 'd-1').map((row) => row.conversationId)).toEqual(['c-1', 'c-2']);
    expect(remoteRecentsFor(payload.recent, 'd-1', '/tmp').map((row) => row.conversationId)).toEqual(['c-2']);
    expect(remoteRecentsFor(null)).toEqual([]);
  });

  it('服务连不上的那句话单独取出来，和离线历史一起显示', () => {
    expect(remoteCatalogError({ error: '连不上服务端' })).toBe('连不上服务端');
    expect(remoteCatalogError({ error: { message: '超时' } })).toBe('超时');
    expect(remoteCatalogError(payload)).toBe('');
    expect(remoteCatalogError(null)).toBe('');
  });
});

describe('地址与草稿', () => {
  it('深链只认自己写得出来的四个键', () => {
    expect(remoteRouteFromSearch({ view: 'remote', conversationId: 'c-1', cwd: '/tmp', junk: '1' })).toEqual({
      view: 'remote',
      conversationId: 'c-1',
      deviceId: '',
      cwd: '/tmp',
    });
    expect(remoteRouteFromSearch(undefined)).toEqual({ view: '', conversationId: '', deviceId: '', cwd: '' });
  });

  it('写回地址时空值不占位', () => {
    expect(remoteSearchFor({ view: 'remote', deviceId: 'd-1', cwd: '', conversationId: '' })).toEqual({
      view: 'remote',
      deviceId: 'd-1',
    });
  });

  it('草稿按会话分，新建中的按「电脑 + 目录」分', () => {
    expect(remoteDraftKey({ conversationId: 'c-1', deviceId: 'd-1', cwd: '/a' })).toBe('remote:c-1');
    expect(remoteDraftKey({ deviceId: 'd-1', cwd: '/a' })).toBe('remote-new:d-1:/a');
    expect(remoteDraftKey({})).toBe('remote-new');
  });

  it('草稿留在本窗口的 sessionStorage 里：刷新还在，关窗口就没了，也不进同步', () => {
    const box = memoryStorage();
    let drafts = writeRemoteDraft({}, 'remote:c-1', '先看日志', box);
    drafts = writeRemoteDraft(drafts, 'remote:c-2', '另一条', box);
    expect(readRemoteDrafts(box)).toEqual({ 'remote:c-1': '先看日志', 'remote:c-2': '另一条' });
    // 发出去之后（空文本）这一条就没了，别的会话的草稿不受影响
    drafts = writeRemoteDraft(drafts, 'remote:c-1', '', box);
    expect(readRemoteDrafts(box)).toEqual({ 'remote:c-2': '另一条' });
  });

  it('存储坏了、超长、或根本没有存储时都不炸', () => {
    const box = memoryStorage();
    box.setItem(REMOTE_DRAFT_STORAGE, '{坏掉的 JSON');
    expect(readRemoteDrafts(box)).toEqual({});
    expect(readRemoteDrafts(null)).toEqual({});
    const long = 'x'.repeat(8_001);
    expect(writeRemoteDraft({}, 'remote:c-1', long, box)['remote:c-1']).toBe(long);
    expect(readRemoteDrafts(box)).toEqual({});
    // 存储拒绝写入（配额满）时返回的仍是内存里那一份
    const locked = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded'); }, removeItem: () => {} };
    expect(writeRemoteDraft({}, 'remote:c-1', 'ok', locked)).toEqual({ 'remote:c-1': 'ok' });
  });

  it('草稿条目有上限，不会把窗口存储塞满', () => {
    const box = memoryStorage();
    let drafts = {};
    for (let i = 0; i < 50; i += 1) drafts = writeRemoteDraft(drafts, `remote:c-${i}`, `t${i}`, box);
    expect(Object.keys(readRemoteDrafts(box))).toHaveLength(40);
    expect(readRemoteDrafts(box)['remote:c-49']).toBe('t49');
  });
});

describe('身份行与状态行', () => {
  it('绑定的是哪台机器哪个目录', () => {
    expect(remoteTargetLabel(status())).toBe('office-mac · /Users/me/work');
    expect(remoteTargetLabel(status({ deviceName: '', cwd: '' }))).toBe('d-1');
    expect(remoteTargetLabel(null)).toBe('');
  });

  it('状态行覆盖在线 / 准备 / 在跑 / 等确认 / 出错', () => {
    expect(remoteStatusText(null)).toContain('正在连接');
    expect(remoteStatusText(status())).toContain('空闲');
    expect(remoteStatusText(status({ pending: 'r-1' }))).toContain('还在跑');
    expect(remoteStatusText(status({ awaitingConfirmation: true, pending: 'r-1' }))).toContain('确认');
    expect(remoteStatusText(status({ peerOnline: false }))).toContain('不在线');
    expect(remoteStatusText(status({ error: '配对已撤销' }))).toBe('配对已撤销');
  });

  it('目录名只取最后一段', () => {
    expect(remoteShortPath('/Users/me/work/')).toBe('work');
    expect(remoteShortPath('')).toBe('');
  });
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => map.set(key, value),
    removeItem: (key: string) => map.delete(key),
  };
}

describe('AskDock 的那道题', () => {
  it('原样透传对端的题（选项 id 就是答回去的 id），只补两处默认值', () => {
    const ask = remoteAskForDock({
      id: 'ask-1',
      title: '要合并吗',
      detail: '两个文件冲突',
      multiple: false,
      options: [
        { id: 'yes', label: '合并', description: '保留双方' },
        { label: '没有 id 的选项' },
      ],
      timeoutRemainingMs: 30_000,
      timeoutPaused: true,
      display: { hint: false },
    });
    expect(ask).toMatchObject({
      id: 'ask-1',
      title: '要合并吗',
      detail: '两个文件冲突',
      multiple: false,
      timeoutRemainingMs: 30_000,
      timeoutPaused: true,
      display: { hint: false },
    });
    expect(ask.options).toEqual([{ id: 'yes', label: '合并', description: '保留双方' }]);
  });

  it('没有 id 的题不画（答回去也没人认），标题与选项都有兜底', () => {
    expect(remoteAskForDock({ options: [] })).toBeNull();
    expect(remoteAskForDock(null)).toBeNull();
    const bare = remoteAskForDock({ id: 'a' });
    expect(bare.title).toContain('等你回答');
    expect(bare.options).toEqual([]);
  });
});

describe('requestId', () => {
  it('用 crypto.randomUUID，且每次是新的一句', () => {
    const first = newRequestId();
    const second = newRequestId();
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(first).not.toBe(second);
    // 对端要求 /^[a-zA-Z0-9_-]{1,128}$/：uuid 要过这道校
    expect(first).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
  });
});

/**
 * 只有执行端能做的那几个动作（提交 / 三种压缩）。这边只判定「现在能不能点」，
 * 以及「菜单开着的时候目标是哪一条会话」——真正干活的一行代码都不在控制端。
 */
describe('远程动作：谁支持', () => {
  const supported = status({ actions: ['commit', 'compact-quick', 'compact-model', 'compact-handoff'] });

  it('顺序由这边定：对端给什么顺序都按固定菜单排', () => {
    expect(remoteActionsOf(status({ actions: ['compact-model', 'commit'] }))).toEqual(['commit', 'compact-model']);
    expect(remoteActionsOf(supported)).toEqual(REMOTE_ACTION_IDS);
  });

  it('缺失、旧端、脏数据都等于「一个都不支持」', () => {
    expect(remoteActionsOf(status())).toEqual([]);
    expect(remoteActionsOf(status({ actions: 'commit' }))).toEqual([]);
    expect(remoteActionsOf(status({ actions: ['fork', 'commit'] }))).toEqual(['commit']);
    expect(remoteActionsOf(null)).toEqual([]);
  });

  it('文案与执行端 / 本机会话菜单一致', () => {
    expect(remoteActionLabel('commit')).toBe('Commit');
    expect(remoteActionLabel('compact-quick')).toBe('快速压缩');
    expect(remoteActionLabel('compact-model')).toBe('模型压缩');
    expect(remoteActionLabel('compact-handoff')).toBe('交接并压缩');
    expect(remoteActionLabel('fork')).toBe('');
    expect(isRemoteCompactAction('commit')).toBe(false);
    expect(isRemoteCompactAction('compact-handoff')).toBe(true);
  });
});

describe('远程动作：现在能不能触发', () => {
  const ready = status({ actions: REMOTE_ACTION_IDS.slice() });

  it('一切正常时四项都能点，Commit 与压缩各自放行', () => {
    expect(remoteActionItems(ready, 'c-1').map((item) => item.disabled)).toEqual([false, false, false, false]);
  });

  it('没连上 / 不在线 / 等确认 / 准备中 / 报错：一条都不许发', () => {
    const items = (patch: Record<string, unknown>) => remoteActionItems(status({ actions: REMOTE_ACTION_IDS.slice(), ...patch }), 'c-1');
    expect(items({ peerOnline: false }).every((item) => item.disabled)).toBe(true);
    expect(items({ awaitingConfirmation: true, pending: 'r-1' }).every((item) => item.disabled)).toBe(true);
    expect(items({ ready: false }).every((item) => item.disabled)).toBe(true);
    expect(items({ error: '执行端未授权这个工作区' }).every((item) => item.disabled)).toBe(true);
    expect(remoteActionBlock(null, 'commit')).toContain('还没连上');
    expect(remoteActionBlock(ready, 'fork')).toContain('不认识');
  });

  it('菜单可以开在切换之前：状态对不上这条会话时一律禁掉', () => {
    expect(remoteActionBlock(status({ actions: REMOTE_ACTION_IDS.slice(), conversationId: 'c-old' }), 'commit', 'c-1')).toContain(
      '另一条会话',
    );
    // 不给 conversationId（单元层面的纯判定）时不额外拦
    expect(remoteActionBlock(status({ actions: REMOTE_ACTION_IDS.slice(), conversationId: 'c-old' }), 'commit')).toBe('');
  });

  it('执行端不支持这个动作时如实说，而不是点了才发现', () => {
    const old = status({ actions: ['commit'] });
    expect(remoteActionBlock(old, 'commit')).toBe('');
    expect(remoteActionBlock(old, 'compact-quick')).toContain('尚未提供');
    expect(remoteActionBlock(status(), 'commit')).toContain('尚未提供');
  });

  it('上一个动作还没结账之前不能再来一个，做完（ok / error / uncertain）就放开', () => {
    for (const state of ['waiting', 'running'] as const) {
      const busy = status({ actions: REMOTE_ACTION_IDS.slice(), operation: { action: 'compact-quick', status: state } });
      expect(remoteActionBlock(busy, 'commit')).toContain('还没结束');
      expect(remoteActionBlock(busy, 'compact-quick')).toContain('还没结束');
    }
    for (const state of ['ok', 'error', 'uncertain'] as const) {
      const done = status({ actions: REMOTE_ACTION_IDS.slice(), operation: { action: 'commit', status: state } });
      expect(remoteActionBlock(done, 'commit')).toBe('');
    }
  });

  it('压缩只对真有 sessionId 且空闲的会话开放；Commit 不受这两条限制', () => {
    const draft = status({ actions: REMOTE_ACTION_IDS.slice(), sessionId: '' });
    expect(remoteActionBlock(draft, 'compact-quick')).toContain('还没落到');
    expect(remoteActionBlock(draft, 'commit')).toBe('');

    const running = status({ actions: REMOTE_ACTION_IDS.slice(), pending: 'r-1' });
    expect(remoteActionBlock(running, 'compact-model')).toContain('还在跑');
    expect(remoteActionBlock(running, 'compact-handoff')).toContain('还在跑');
    // Commit 是一段独立的 git 流程，不拿这条会话的轮次
    expect(remoteActionBlock(running, 'commit')).toBe('');
  });

  it('执行端自己在压（status.maintenance）：三个压缩禁用，Commit 照旧', () => {
    const compacting = status({ actions: REMOTE_ACTION_IDS.slice(), maintenance: '压缩' });
    expect(remoteActionBlock(compacting, 'commit')).toBe('');
    for (const action of ['compact-quick', 'compact-model', 'compact-handoff'] as const) {
      expect(remoteActionBlock(compacting, action)).toContain('压缩');
    }
    const items = remoteActionItems(compacting, 'c-1');
    expect(items.find((item) => item.id === 'commit')).toMatchObject({ disabled: false });
    expect(items.filter((item) => item.id.startsWith('compact-')).every((item) => item.disabled)).toBe(true);
    // 判断依据是状态本身，不是时间或轮次：清掉 maintenance 立刻恢复
    expect(remoteActionBlock(status({ actions: REMOTE_ACTION_IDS.slice() }), 'compact-quick')).toBe('');
  });

  it('禁用时的那句话就是 title，不会被画成一根不能点的空白按钮', () => {
    const items = remoteActionItems(status({ actions: ['commit'] }), 'c-1');
    expect(items.find((item) => item.id === 'commit')).toMatchObject({ disabled: false, reason: '' });
    const compact = items.find((item) => item.id === 'compact-quick');
    expect(compact?.disabled).toBe(true);
    expect(compact?.reason).toContain('尚未提供');
  });
});

describe('远程动作：执行端报回来的进度', () => {
  it('认得那五种状态，别的形状当「没有操作」', () => {
    expect(remoteOperation(status())).toBeNull();
    expect(remoteOperation(status({ operation: { action: 'commit', status: 'running', requestId: 'q-1' } }))).toEqual({
      requestId: 'q-1',
      action: 'commit',
      state: 'running',
      message: '',
    });
    expect(remoteOperation(status({ operation: { action: 'commit', status: '无聊状态' } }))).toBeNull();
    expect(remoteOperation(status({ operation: { status: 'ok' } }))).toBeNull();
    expect(remoteOperation(status({ operation: 'ok' }))).toBeNull();
  });

  it('投递中 / 进行中算「没结账」，三种终态都算结束', () => {
    expect(remoteOperationActive({ state: 'waiting' } as never)).toBe(true);
    expect(remoteOperationActive({ state: 'running' } as never)).toBe(true);
    expect(remoteOperationActive({ state: 'ok' } as never)).toBe(false);
    expect(remoteOperationActive(null)).toBe(false);
  });

  it('每种状态都有一句人话，失败与不确定带上执行端给的原因', () => {
    expect(remoteOperationText({ action: 'commit', state: 'waiting', message: '' } as never)).toContain('等它接手');
    expect(remoteOperationText({ action: 'commit', state: 'running', message: '' } as never)).toContain('进行中');
    expect(remoteOperationText({ action: 'commit', state: 'ok', message: '' } as never)).toBe('Commit完成');
    expect(remoteOperationText({ action: 'commit', state: 'ok', message: '已提交 4abc123，未推送' } as never)).toBe('已提交 4abc123，未推送');
    expect(remoteOperationText({ action: 'compact-model', state: 'error', message: '没有模型接口' } as never)).toBe(
      '模型压缩失败：没有模型接口',
    );
    expect(remoteOperationText({ action: 'commit', state: 'uncertain', message: '进程已退出' } as never)).toContain(
      '结果不确定',
    );
    expect(remoteOperationText(null)).toBe('');
  });

  it('颜色只分成功 / 失败 / 不确定 / 还在跑', () => {
    expect(remoteOperationTone({ action: 'commit', state: 'ok' } as never)).toBe('ok');
    expect(remoteOperationTone({ action: 'commit', state: 'error' } as never)).toBe('error');
    const skipped = remoteOperation(status({ operation: { action: 'commit', status: 'skipped', message: '没有可提交的变化' } }));
    expect(remoteOperationLine({ operation: skipped })).toEqual({ text: '没有可提交的变化', tone: 'idle' });
    expect(remoteOperationTone({ action: 'commit', state: 'uncertain' } as never)).toBe('warn');
    expect(remoteOperationTone({ action: 'commit', state: 'running' } as never)).toBe('busy');
    expect(remoteOperationTone(null)).toBe('');
  });

  it('那一行只有两个来源：这边还在投递，或者执行端报了进度', () => {
    const operation = remoteOperation(status({ operation: { action: 'commit', status: 'running' } }));
    expect(remoteOperationLine({})).toEqual({ text: '', tone: '' });
    expect(remoteOperationLine({ delivering: { action: 'compact-quick' }, operation })).toEqual({
      text: '快速压缩：正在交给那台电脑…',
      tone: 'busy',
    });
    expect(remoteOperationLine({ operation })).toEqual({ text: 'Commit进行中…', tone: 'busy' });
    // 丢了回执由执行端的 operation 说（waiting → running → ok/error/uncertain），
    // 这一行不自己编第三种来源
    expect(remoteOperationLine({ operation: remoteOperation(status({ operation: { action: 'commit', status: 'uncertain' } })) })).toMatchObject({
      tone: 'warn',
    });
  });
});

describe('远程动作与输入条、轮询节奏', () => {
  it('压缩跑着的时候不能发（那几句话会被一起折进摘要），Commit 跑着时照常', () => {
    const compacting = status({ operation: { action: 'compact-quick', status: 'running' } });
    expect(remoteSendBlock(compacting)).toContain('快速压缩');
    const committing = status({ operation: { action: 'commit', status: 'running' } });
    expect(remoteSendBlock(committing)).toBe('');
    // 已经结束的结果不挡输入
    expect(remoteSendBlock(status({ operation: { action: 'compact-model', status: 'ok' } }))).toBe('');
  });

  it('执行端自己在压（maintenance）时也不能发，状态行与轮询跟着它变', () => {
    const compacting = status({ maintenance: '压缩' });
    expect(remoteSendBlock(compacting)).toContain('正在压缩');
    expect(remoteStatusText(compacting)).toContain('正在压缩');
    expect(remotePollDelay(compacting)).toBe(REMOTE_POLL_BUSY_MS);
    // 只有真状态（执行端说的）才算：空串、null、脏数据都不算「正在压」
    expect(remoteMaintenance(compacting)).toBe('压缩');
    expect(remoteMaintenance(status({ maintenance: '' }))).toBeNull();
    expect(remoteMaintenance(status({ maintenance: null }))).toBeNull();
    expect(remoteMaintenance(status({ maintenance: 1 }))).toBeNull();
    expect(remoteSendBlock(status({ maintenance: null }))).toBe('');
  });

  it('手上的动作没结账时轮询快一档：它的结果就是下一次要拿的东西', () => {
    expect(remotePollDelay(status({ operation: { action: 'commit', status: 'waiting' } }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status({ operation: { action: 'commit', status: 'running' } }))).toBe(REMOTE_POLL_BUSY_MS);
    expect(remotePollDelay(status({ operation: { action: 'commit', status: 'ok' } }))).toBe(REMOTE_POLL_IDLE_MS);
  });
});

describe('远程动作的目标快照与入参', () => {
  // 目标就是地址里的三件：状态只在「确实是这条路由」时补 sessionId 与显示名
  const route = { view: 'remote', conversationId: 'c-1', deviceId: 'd-1', cwd: '/Users/me/work' };

  it('身份三件取地址：状态只补 sessionId 与显示名', () => {
    const target = remoteActionTarget(route, status());
    expect(target).toEqual({
      conversationId: 'c-1',
      deviceId: 'd-1',
      cwd: '/Users/me/work',
      sessionId: 's-1',
      machine: 'office-mac',
      label: 'office-mac · /Users/me/work',
    });
    // 还没有第一次 remotePoll 的状态时就是地址里那几件
    expect(remoteActionTarget(route, null)).toMatchObject({ sessionId: '', machine: 'd-1' });
    // 缺件的链接连目标都拼不出来（不猜）
    expect(remoteActionTarget({ ...route, conversationId: '' }, null)).toBeNull();
    expect(remoteActionTarget({ conversationId: 'c-1' }, status())).toBeNull();
  });

  it('状态对不上这条路由时不借它的 sessionId 去操作', () => {
    expect(remoteActionTarget(route, status({ conversationId: 'c-9' }))).toMatchObject({ sessionId: '' });
    expect(remoteActionTarget(route, status({ cwd: '/srv/other', sessionId: 's-9' }))).toMatchObject({ sessionId: '' });
  });

  it('入参就是约定的那一份，字段一个不多一个不少', () => {
    const target = remoteActionTarget(route, status());
    expect(remoteActionRequest(target, 'commit', 'q-1', 's-1')).toEqual({
      conversationId: 'c-1',
      deviceId: 'd-1',
      cwd: '/Users/me/work',
      sessionId: 's-1',
      requestId: 'q-1',
      action: 'commit',
    });
    expect(remoteActionRequest(target, 'compact-quick', 'q-2', 'other-session')).toBeNull();
    const draft = remoteActionTarget(route, status({ sessionId: '' }));
    expect(remoteActionRequest(draft, 'commit', 'q-2')?.sessionId).toBe('');
    expect(remoteActionRequest(target, 'fork', 'q-3')).toBeNull();
    expect(remoteActionRequest(target, 'commit', '')).toBeNull();
    expect(remoteActionRequest(null, 'commit', 'q-4')).toBeNull();
  });
});
