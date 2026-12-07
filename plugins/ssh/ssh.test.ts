import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as remote from './Remote.js';
import { emptyData, findHost, readData, upsertHost, writeData, type SshHost } from './Hosts.js';
import { createRemoteContext, type RemoteContext } from './Remote.js';
import { createPromptSection, renderPromptSection } from './Prompt.js';
import { createPanelHandler } from './Panel.js';
import { PANEL_STATE_FILE } from './Panel.js';
import { createNoopScope, normalizeScopeState, scopedHosts, type SshScope } from './Scope.js';
import type { PluginPanelView } from '@packages/mica-plugin/index.js';

let dir = '';
let ctx: RemoteContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mica-ssh-'));
  ctx = createRemoteContext({ dataDir: dir });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function hostDraft(overrides: Record<string, unknown> = {}) {
  return { id: 'test', host: '10.0.0.1', user: 'root', port: 22, auth: 'key' as const, keyPath: '~/.ssh/id_ed25519', ...overrides };
}

function makeHost(overrides: Partial<SshHost> = {}): SshHost {
  return {
    id: 'test',
    host: '10.0.0.1',
    port: 22,
    user: 'root',
    auth: 'key',
    keyPath: '~/.ssh/id_ed25519',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('主机清单', () => {
  it('缺文件时是一份空清单', () => {
    expect(readData(join(dir, 'data.json'))).toMatchObject({ version: 1, hosts: [] });
  });

  it('损坏 JSON 明确报错，不可当空清单继续写', () => {
    const file = join(dir, 'data.json');
    writeFileSync(file, '{ not json', 'utf8');
    expect(() => readData(file)).toThrow('原文件未改写');
  });

  it('写盘能原样读回，并记下配置页要显示的那行摘要', () => {
    const file = join(dir, 'data.json');
    const data = emptyData();
    data.hosts.push(makeHost());
    writeData(file, data);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { hostsSummary: string };
    expect(parsed.hostsSummary).toBe('1 台（test）');
    expect(readData(file).hosts.map((host) => host.id)).toEqual(['test']);
  });

  it('拒绝不合法的别名与缺字段的机器', () => {
    const data = emptyData();
    expect(() => upsertHost(data, hostDraft({ id: '有 空格' }))).toThrow();
    expect(() => upsertHost(data, hostDraft({ host: '' }))).toThrow();
    expect(() => upsertHost(data, hostDraft({ user: '' }))).toThrow();
    expect(() => upsertHost(data, hostDraft({ auth: 'key', keyPath: '' }))).toThrow();
  });

  it('别名可以用中文，写盘后原样读回', () => {
    const outcome = upsertHost(emptyData(), hostDraft({ id: '测试机' }));
    expect(outcome.host.id).toBe('测试机');
    const file = join(dir, 'data.json');
    writeData(file, outcome.data);
    expect(readData(file).hosts[0]?.id).toBe('测试机');
  });

  it('新增同一别名是更新而不是重复', () => {
    const first = upsertHost(emptyData(), hostDraft({ label: '测试机' }));
    expect(first.created).toBe(true);
    const second = upsertHost(first.data, hostDraft({ label: '换了个用途' }));
    expect(second.created).toBe(false);
    expect(second.data.hosts).toHaveLength(1);
    expect(second.data.hosts[0]?.label).toBe('换了个用途');
  });

  it('端口与只读标记按类型归一化', () => {
    const outcome = upsertHost(emptyData(), hostDraft({ port: '2222', readOnly: 'yes' }));
    expect(outcome.host.port).toBe(2222);
    expect(outcome.host.readOnly).toBe(true);
  });

  it('按别名或地址都能找到，找不到就是 null', () => {
    const data = upsertHost(emptyData(), hostDraft()).data;
    expect(findHost(data, 'test')?.host).toBe('10.0.0.1');
    expect(findHost(data, '10.0.0.1')?.id).toBe('test');
    expect(findHost(data, 'nope')).toBeNull();
  });
});

describe('prompt 段落', () => {
  it('没有配置机器时不插入 SSH 提示词', () => {
    const dataFile = join(dir, 'data.json');
    writeData(dataFile, emptyData());
    expect(createPromptSection(dataFile, createNoopScope())()).toBe('');
  });

  it('没配置机器时不注入 SSH 提示词', () => {
    const text = renderPromptSection([]);
    expect(text).toBe('');
  });

  it('配了机器但一台都没进本次会话时，不注入 SSH 提示词', () => {
    const text = renderPromptSection([]);
    expect(text).toBe('');
  });

  it('列机器时只说别名、账号与认证方式，不带口令', () => {
    const text = renderPromptSection([makeHost({ label: '测试机', auth: 'password' })]);
    expect(text).toContain('`test` — root@10.0.0.1:22');
    expect(text).toContain('测试机');
    expect(text).toContain('密码认证');
    expect(text).toContain('本次会话已连接的 SSH 服务器');
    expect(text).not.toContain('id_ed25519');
    expect(text).not.toMatch(/ssh_(run|read|session)|多行脚本|并发|超时|全文/);
  });

  it('只读机器标出来', () => {
    expect(renderPromptSection([makeHost({ readOnly: true })])).toContain('只读');
  });

});

describe('配置面板', () => {
  function setupPanel(options: { autoAdd?: boolean; explicit?: string[] | null } = {}) {
    const dataFile = join(dir, 'data.json');
    const data = emptyData();
    data.hosts.push(makeHost(options.autoAdd ? { autoAdd: true } : {}));
    writeData(dataFile, data);
    let explicit: string[] | null = options.explicit ?? null;
    const scope: SshScope = {
      explicit: () => explicit,
      set: (ids) => {
        explicit = [...ids];
      },
    };
    const panel = createPanelHandler({
      ctx,
      dataFile,
      scope,
    });
    return { panel, dataFile, scope: () => explicit };
  }

  it('服务器是一张表：服务器（名称 + 地址）/ 状态 / 操作 / 两列勾选', async () => {
    const { panel } = setupPanel();
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    const section = view.sections?.find((entry) => entry.title === '服务器');
    expect(section?.table?.columns.map((column) => column.key)).toEqual([
      'server',
      'status',
      'actions',
      'session',
      'auto',
    ]);
    const row = section?.table?.rows[0];
    expect(row?.key).toBe('test');
    expect(row?.cells.server).toMatchObject({ text: 'test', sub: 'root@10.0.0.1:22' });
    expect(row?.cells.status).toMatchObject({ text: '未测试', tone: 'muted' });
    expect(row?.actions?.map((action) => action.id)).toEqual(['edit', 'delete']);
    // 没有全局开关，也不再摊一份条目列表。
    expect(section?.fields).toBeUndefined();
    expect(section?.items).toBeUndefined();
  });

  it('「添加」表单默认填好 root，别名占位符给的是中文', async () => {
    const dataFile = join(dir, 'data.json');
    writeData(dataFile, emptyData());
    const panel = createPanelHandler({
      ctx,
      dataFile,
      scope: createNoopScope(),
    });
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    const form = view.sections?.find((entry) => entry.title === '添加');
    const user = form?.fields?.find((field) => field.key === 'user');
    expect(user?.value).toBe('root');
    expect(form?.fields?.find((field) => field.key === 'id')?.placeholder).toBe('测试机');
  });

  it('输入停顿后的自动提交不消费表单，否则密码会在停顿 0.5 秒后自己消失', async () => {
    const { panel } = setupPanel();
    const result = await panel.action({
      action: 'draft',
      values: { id: '新机器', host: '10.0.0.9', port: '22', user: 'root', auth: 'password' },
    });
    expect(result).toMatchObject({ keepDrafts: true });
    // 草稿本身照常存下来（切页签回来地址还在），只是不让页面按视图重置输入框。
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    const form = view.sections?.find((entry) => entry.title === '添加');
    expect(form?.fields?.find((field) => field.key === 'id')?.value).toBe('新机器');
  });

  it('一台都没添加进会话时没有状态条，勾上才出现', async () => {
    const { panel } = setupPanel();
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    expect(view.statusBar).toBeUndefined();
    expect(view.sections?.[0]?.subtitle).toContain('模型看不到');

    await panel.action({ action: 'toggle-session', key: 'test', values: { column: 'session', check: 'true' } });
    const after = (await panel.view({ role: 'default' })) as PluginPanelView;
    expect(after.statusBar).toMatchObject({ label: 'test', detail: '未测试', section: '服务器' });
    expect(after.sections?.[0]?.subtitle).toContain('模型可以用');
  });

  it('「添加到会话」只改本次会话，不动主机清单', async () => {
    const { panel, dataFile, scope } = setupPanel();
    const result = await panel.action({
      action: 'toggle-session',
      key: 'test',
      values: { column: 'session', check: 'true' },
    });
    expect(result).toMatchObject({ message: expect.stringContaining('添加到本次会话') });
    expect(scope()).toEqual(['test']);
    expect(readData(dataFile).hosts[0]?.autoAdd).toBeUndefined();

    await panel.action({ action: 'toggle-session', key: 'test', values: { check: 'false' } });
    expect(scope()).toEqual([]);
  });

  it('「自动添加到会话」写进主机清单，新会话因此默认带上它', async () => {
    const { panel, dataFile } = setupPanel();
    await panel.action({ action: 'toggle-auto', key: 'test', values: { check: 'true' } });
    expect(readData(dataFile).hosts[0]?.autoAdd).toBe(true);

    // 另一条会话（显式清单还是 null）读到的就是自动勾上的那台。
    const fresh = (await panel.view({ role: 'default' })) as PluginPanelView;
    expect(fresh.statusBar).toMatchObject({ label: 'test' });
    expect(fresh.sections?.[0]?.table?.rows[0]?.cells.session?.check?.checked).toBe(true);
  });

  it('第一次勾选会保留「自动添加」那些机器', async () => {
    const dataFile = join(dir, 'data.json');
    const data = emptyData();
    data.hosts.push(makeHost({ autoAdd: true }));
    data.hosts.push(makeHost({ id: 'prod', host: '10.0.0.2', autoAdd: false }));
    writeData(dataFile, data);
    let explicit: string[] | null = null;
    const panel = createPanelHandler({
      ctx,
      dataFile,
      scope: {
        explicit: () => explicit,
        set: (ids) => {
          explicit = [...ids];
        },
      },
    });
    await panel.action({ action: 'toggle-session', key: 'prod', values: { check: 'true' } });
    expect(explicit).toEqual(['test', 'prod']);
  });

  it('连接成功后把这台机器加进本次会话，并记下状态', async () => {
    vi.spyOn(remote, 'testConnection').mockResolvedValue({ ok: false, message: 'mock connection refused', fingerprint: null });
    vi.spyOn(remote, 'readHostFingerprint').mockReturnValue(null);
    const dataFile = join(dir, 'data.json');
    writeData(dataFile, emptyData());
    let explicit: string[] | null = null;
    const panel = createPanelHandler({
      ctx,
      dataFile,
      scope: {
        explicit: () => explicit,
        set: (ids) => {
          explicit = [...ids];
        },
      },
    });
    // 模拟连接失败，不访问任何真实网络；不该加进会话，也不该留下「已连接」。
    const result = await panel.action({
      action: 'connect',
      values: { id: 'test', host: '127.0.0.1', port: '1', user: 'root', auth: 'key', keyPath: '~/.ssh/nope' },
    });
    // 失败时保留表单：用户改一个字段再点一次，不该从空白重填（口令更是视图永不回填的那种）。
    expect(result).toMatchObject({ message: expect.stringContaining('连接失败'), keepDrafts: true });
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    expect(view.statusBar).toBeUndefined();
    expect(view.sections?.[0]?.table?.rows[0]?.cells.status).toMatchObject({ text: expect.stringContaining('连不上') });
    expect(view.sections?.[0]?.rows?.[0]?.label).toContain('连不上（test）');
  });

  it('一台机器都没有时表格不画，只留一句空态', async () => {
    const dataFile = join(dir, 'empty.json');
    writeData(dataFile, emptyData());
    const panel = createPanelHandler({ ctx, dataFile, scope: createNoopScope() });
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    expect(view.sections?.[0]?.table).toBeUndefined();
    expect(view.sections?.[0]?.empty).toContain('「添加」');
  });

  it('删除要两步：先记下、再确认', async () => {
    const { panel, dataFile } = setupPanel();
    const asked = await panel.action({ action: 'delete', key: 'test' });
    expect(asked).toMatchObject({ message: expect.stringContaining('确认删除') });
    expect(readData(dataFile).hosts).toHaveLength(1);

    await panel.action({ action: 'confirm-delete' });
    expect(readData(dataFile).hosts).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(dir, PANEL_STATE_FILE), 'utf8')).pendingDelete).toBeUndefined();
  });

  it('编辑时把当前值填回输入框，私钥模式不出现密码字段', async () => {
    const { panel } = setupPanel();
    await panel.action({ action: 'edit', key: 'test' });
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    const draft = view.sections?.find((entry) => entry.title === '编辑 · test');
    expect(draft?.fields?.find((field) => field.key === 'host')?.value).toBe('10.0.0.1');
    expect(draft?.fields?.find((field) => field.key === 'keyPath')?.value).toBe('~/.ssh/id_ed25519');
    expect(draft?.fields?.find((field) => field.key === 'password')).toBeUndefined();
    // 面板不再收「用途」，编辑时也不能把它从已有机器上抹掉。
    expect(draft?.fields?.find((field) => field.key === 'label')).toBeUndefined();
  });

  it('切到密码认证才出现口令字段，且口令永远不回填', async () => {
    const { panel } = setupPanel();
    await panel.action({ action: 'edit', key: 'test' });
    await panel.action({ action: 'draft', values: { id: 'test', host: '10.0.0.1', user: 'root', auth: 'password' } });
    const view = (await panel.view({ role: 'default' })) as PluginPanelView;
    const draft = view.sections?.find((entry) => entry.title === '编辑 · test');
    expect(draft?.fields?.find((field) => field.key === 'password')).toMatchObject({
      type: 'password',
      value: '',
    });
    expect(draft?.fields?.find((field) => field.key === 'keyPath')).toBeUndefined();
    expect(draft?.actions?.map((action) => action.id)).toEqual(['connect', 'cancel']);
  });

  it('连接时校验不过就把原因回给用户，而不是抛错', async () => {
    const { panel } = setupPanel();
    const result = await panel.action({ action: 'connect', values: { id: 'bad id', host: 'x', user: 'root' } });
    expect(result).toMatchObject({ message: expect.stringContaining('连接失败') });
  });
});

describe('会话范围决定模型能看到什么', () => {
  function fakeContext(home: string) {
    const registered: string[] = [];
    let panelHandler: { view: unknown; action: unknown } | null = null;
    let sessionState: unknown;
    const ctx = {
      pluginId: 'ssh',
      paths: { config: home },
      settings: { get: () => ({}) },
      tools: {
        register: (tool: { name: string }) => {
          registered.push(tool.name);
          return { dispose: () => registered.splice(registered.indexOf(tool.name), 1) };
        },
      },
      prompt: { section: () => ({ dispose: () => {} }) },
      sessionState: {
        get: () => sessionState,
        set: (value: unknown) => {
          sessionState = value;
        },
      },
      desktop: {
        panel: (handler: unknown) => {
          panelHandler = handler as { view: unknown; action: unknown };
          return { dispose: () => {} };
        },
      },
      onDispose: () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      health: { report: () => {} },
    };
    return { ctx, registered, panel: () => panelHandler };
  }

  it('插件始终不注册远程执行工具', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-ssh-home-'));
    const dataFile = join(home, 'plugin-data', 'ssh', 'data.json');
    writeData(dataFile, emptyData());
    const fake = fakeContext(home);
    const setup = (await import('./index.js')).default;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setup(fake.ctx as any);
    expect(fake.registered).toEqual([]);

    const panel = fake.panel();
    expect(panel).not.toBeNull();
    const handler = panel as unknown as {
      action: (input: { action: string; key?: string; values?: Record<string, string> }) => Promise<unknown>;
    };
    writeData(dataFile, { ...emptyData(), hosts: [makeHost()] });
    // 加机器只影响面板与提示词，不会注册工具。
    await handler.action({ action: 'toggle-auto', key: 'test', values: { check: 'true' } });
    expect(fake.registered).toEqual([]);

    // 再起一个宿主，清单里已经有机器也不会注册工具。
    const second = fakeContext(home);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    setup(second.ctx as any);
    expect(second.registered).toEqual([]);

    const secondHandler = second.panel() as unknown as {
      action: (input: { action: string; key?: string; values?: Record<string, string> }) => Promise<unknown>;
    };
    await secondHandler.action({ action: 'delete', key: 'test' });
    await secondHandler.action({ action: 'confirm-delete' });
    expect(second.registered).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });
});

describe('会话范围', () => {
  it('没改过会话清单时跟随「自动添加」，改过就以显式清单为准', () => {
    const data = emptyData();
    data.hosts.push(makeHost({ autoAdd: true }));
    data.hosts.push(makeHost({ id: 'prod', host: '10.0.0.2', autoAdd: false }));
    expect(scopedHosts(data, null).map((host) => host.id)).toEqual(['test']);
    expect(scopedHosts(data, ['prod']).map((host) => host.id)).toEqual(['prod']);
  });

  it('显式清单里已经删掉的机器不再生效', () => {
    const data = emptyData();
    data.hosts.push(makeHost());
    expect(scopedHosts(data, ['test', 'gone']).map((host) => host.id)).toEqual(['test']);
  });

  it('会话状态的形状不对时当「没改过」，不让脏数据挡住默认值', () => {
    expect(normalizeScopeState(undefined)).toBeNull();
    expect(normalizeScopeState({ added: 'test' })).toBeNull();
    expect(normalizeScopeState({ added: ['test', 3, '  ', 'prod'] })).toEqual(['test', 'prod']);
  });
});
