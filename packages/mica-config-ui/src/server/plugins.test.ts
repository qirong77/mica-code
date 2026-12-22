import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { micaConfig } from '@packages/mica-config/index.js';
import * as micaAgent from '@packages/mica-agent/index.js';
import {
  getPluginStatusRows,
  getPluginsDetails,
  setPluginEnabled,
  setPluginSettings,
  testPluginLlm,
} from './plugins.js';
import { createPluginDataApi } from '@packages/mica-plugin/PluginData.js';

const tempDirectories: string[] = [];
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.MICA_HOME;
  process.env.MICA_HOME = mkTempDir();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = previousHome;
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('getPluginsDetails', () => {
  it('refreshes only declared runtime rows, keeps connection data separate, and expires live activity', () => {
    const id = 'user.live-status';
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'live-status');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'live-status',
        name: 'Live Status',
        version: '1.0.0',
        status: [
          { key: 'syncState', label: '进度', live: true },
          { key: 'lastSyncResult', label: '最近结果', live: true },
          { key: 'connectionState', label: '连接' },
        ],
      }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');
    const data = createPluginDataApi(process.env.MICA_HOME!, id);
    data.write({ connectionState: '已断开', syncState: '不从连接数据读进度' });
    data.documents.write('status', {
      syncState: { text: '正在上传 · 已处理 2 项', expiresAt: Date.now() + 60_000 },
      lastSyncResult: { text: '本轮已同步', tone: 'ok' },
      connectionState: '不能覆盖工作区连接',
      undeclared: '不能输出未声明的值',
    });
    const rows = getPluginStatusRows(id);
    expect(rows).toEqual(getPluginsDetails().plugins.find((row) => row.id === id)?.status);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'syncState', live: true, value: '正在上传 · 已处理 2 项' }),
        expect.objectContaining({ key: 'lastSyncResult', value: '本轮已同步', tone: 'ok' }),
        expect.objectContaining({ key: 'connectionState', value: '已断开' }),
      ]),
    );
    expect(rows.some((row) => row.key === 'undeclared')).toBe(false);
    data.documents.write('status', { deployState: { text: '旧的部署状态', expiresAt: Date.now() - 1, tone: 'ok' } });
    expect(getPluginStatusRows(id).find((row) => row.key === 'syncState')).toMatchObject({
      value: null,
      tone: null,
    });
    setPluginEnabled(id, false);
    expect(getPluginStatusRows(id)).toEqual([]);
    expect(getPluginStatusRows(`../${id}`)).toEqual([]);
  });

  it('stores only the declared mica-server settings and accepts an empty address', () => {
    const save = (values: Record<string, unknown>) =>
      setPluginSettings('mica-server', values).plugins.find((row) => row.id === 'mica-server');
    expect(save({ serverUrl: '', machineName: '', token: 'discarded' })?.settings?.values).toEqual({
      serverUrl: '',
      machineName: '',
    });
    expect(
      save({
        serverUrl: 'https://sessions.example.test',
        machineName: 'Studio',
      })?.settings?.values,
    ).toEqual({
      serverUrl: 'https://sessions.example.test',
      machineName: 'Studio',
    });
  });

  it('lists official plugins even when nothing is installed', () => {
    const details = getPluginsDetails();

    const todo = details.plugins.find((plugin) => plugin.id === 'todo');
    expect(todo).toMatchObject({ source: 'official', state: 'enabled' });
    expect(todo?.location).toBe('plugins/todo');
    expect(details.officialDir).toBe('plugins');
    expect(details.statePath).toBe(join(process.env.MICA_HOME!, 'plugins-state.json'));
  });

  it('describes installed user plugins and their files', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'hello');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'hello', name: 'Hello', version: '1.2.0', description: 'Says hi', main: 'index.js' }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');

    const hello = getPluginsDetails().plugins.find((plugin) => plugin.id === 'user.hello');
    expect(hello).toMatchObject({
      name: 'Hello',
      version: '1.2.0',
      source: 'user',
      state: 'enabled',
      location: pluginDir,
    });
    expect(hello?.manifestFile).toBe(join(pluginDir, 'plugin.json'));
  });

  it('exposes composer controls only for bundled plugins that declare them', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'composer');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'composer',
        name: 'Composer',
        version: '1.0.0',
        desktop: { composer: true },
      }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');

    const details = getPluginsDetails();
    expect(details.plugins.find((plugin) => plugin.id === 'todo')?.desktopComposer).toBe(false);
    expect(details.plugins.find((plugin) => plugin.id === 'user.composer')).toMatchObject({
      source: 'user',
      state: 'enabled',
      desktopComposer: false,
    });
  });

  it('marks broken plugins as failed with the manifest error', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'broken');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'plugin.json'), '{"id":"broken"}');

    const broken = getPluginsDetails().plugins.find((plugin) => plugin.id === 'user.broken');
    expect(broken?.state).toBe('failed');
    expect(broken?.error).toContain('缺少 name');
  });

  it('records the last load status written by the CLI', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'hello');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({ id: 'hello', name: 'Hello', version: '1.2.0', main: 'index.js' }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');
    writeFileSync(
      join(process.env.MICA_HOME!, 'plugin-status.json'),
      JSON.stringify({
        plugins: [{ id: 'user.hello', file: join(pluginDir, 'index.js'), status: 'failed', error: 'boom' }],
      }),
    );

    expect(getPluginsDetails().plugins.find((plugin) => plugin.id === 'user.hello')).toMatchObject({
      state: 'failed',
      loadStatus: 'failed',
      error: 'boom',
    });
  });

  it('matches a load failure by plugin directory when the manifest never parsed', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'unparsable');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      '{"id":"unparsable","name":"x","version":"1.0.0","main":"missing.js"}',
    );
    writeFileSync(
      join(process.env.MICA_HOME!, 'plugin-status.json'),
      JSON.stringify({ loadFailed: [{ file: pluginDir, status: 'failed', error: '入口文件不存在：missing.js' }] }),
    );

    expect(getPluginsDetails().plugins.find((plugin) => plugin.id === 'user.unparsable')).toMatchObject({
      state: 'failed',
      error: '入口文件不存在：missing.js',
    });
  });

  it('reports a host-capability skip without calling the plugin broken', () => {
    // TUI 里没有 `desktop` 这一面：被跳过不等于插件坏了，页面必须同时给出宿主，
    // 否则「在别的宿主里跳过」会被读成故障。
    writeFileSync(
      join(process.env.MICA_HOME!, 'plugin-status.json'),
      JSON.stringify({
        host: 'tui',
        plugins: [
          { id: 'browser-control', status: 'skipped', error: '缺少宿主能力：desktop' },
          { id: 'todo', status: 'loaded' },
        ],
      }),
    );

    const details = getPluginsDetails();
    const skipped = details.plugins.find((plugin) => plugin.id === 'browser-control');
    expect(skipped).toMatchObject({
      state: 'enabled',
      loadStatus: 'skipped',
      loadHost: 'tui',
      skipReason: '缺少宿主能力：desktop',
    });
    expect(skipped?.error).toBeUndefined();
    expect(details.plugins.find((plugin) => plugin.id === 'todo')).toMatchObject({
      state: 'enabled',
      loadStatus: 'loaded',
      loadHost: 'tui',
    });
  });

  it('does not invent a load status for official plugins nobody has assembled yet', () => {
    const plugin = getPluginsDetails().plugins.find((entry) => entry.id === 'todo');
    expect(plugin?.loadStatus).toBeUndefined();
    expect(plugin?.loadHost).toBeUndefined();
  });

  it('resolves declared desktop checks into the catalog rows the page renders', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'needs-permissions');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'needs-permissions',
        name: 'Needs Permissions',
        version: '1.0.0',
        main: 'index.js',
        desktop: { checks: ['screen-recording', 'command-line-tools'] },
      }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');

    const plugin = getPluginsDetails().plugins.find((entry) => entry.id === 'user.needs-permissions');
    // 顺序来自清单，文案与面板地址来自宿主的检查目录——页面自己不认识任何检查项。
    expect(plugin?.desktopChecks.map((check) => check.id)).toEqual(['screen-recording', 'command-line-tools']);
    expect(plugin?.desktopChecks[0]?.label).toBe('屏幕录制');
    expect(plugin?.desktopChecks[0]?.pane).toContain('Privacy_ScreenCapture');
    // 没有可打开的面板时不编一个出来
    expect(plugin?.desktopChecks[1]?.pane).toBeUndefined();
    // 屏幕录制没有公开的「主动登记」接口：页面不该给一个点了没反应的按钮
    expect(plugin?.desktopChecks[0]?.requestAccess).toBeUndefined();
  });

  it('marks only the checks the host can register on demand', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'needs-accessibility');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'needs-accessibility',
        name: 'Needs Accessibility',
        version: '1.0.0',
        main: 'index.js',
        desktop: { checks: ['accessibility', 'screen-recording'] },
      }),
    );
    writeFileSync(join(pluginDir, 'index.js'), 'export default function setup() {}');

    const plugin = getPluginsDetails().plugins.find((entry) => entry.id === 'user.needs-accessibility');
    expect(plugin?.desktopChecks[0]?.requestAccess).toBe(true);
    expect(plugin?.desktopChecks[1]?.requestAccess).toBeUndefined();
  });

  it('reports no desktop checks for a plugin that declares none', () => {
    expect(getPluginsDetails().plugins.find((plugin) => plugin.id === 'todo')?.desktopChecks).toEqual([]);
  });

  /*
   * 运行状态的值由插件自己写进 plugin-data：配置页只按声明取值，不认识具体插件，
   * 也就无法替它判断「通不通」——所以这里只验证取值与语气原样透传。
   */
  it('fills declared status rows from the plugin data file', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'hello');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'index.js'), 'export default () => {};\n');
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'hello',
        name: 'Hello',
        version: '1.0.0',
        main: 'index.js',
        status: [
          { key: 'link', label: '链接', type: 'link' },
          { key: 'service', label: '外部服务', type: 'text' },
          { key: 'missing', label: '没写过', type: 'text' },
        ],
      }),
    );
    const dataDir = join(process.env.MICA_HOME!, 'plugin-data', 'user.hello');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'data.json'),
      JSON.stringify({ link: 'https://x.test/access?token=a', service: { text: '可达', tone: 'ok' } }),
    );

    const plugin = getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello');
    expect(plugin?.status).toEqual([
      { key: 'link', label: '链接', type: 'link', value: 'https://x.test/access?token=a', tone: null },
      { key: 'service', label: '外部服务', type: 'text', value: '可达', tone: 'ok' },
      // 插件还没上报：占位而不是隐藏，那一行本来就在声明里
      { key: 'missing', label: '没写过', type: 'text', value: null, tone: null },
    ]);
  });

  it('treats an unreadable data file as "not reported yet" instead of failing the page', () => {
    const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'hello');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'index.js'), 'export default () => {};\n');
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'hello',
        name: 'Hello',
        version: '1.0.0',
        main: 'index.js',
        status: [{ key: 'service', label: '外部服务', type: 'text' }],
      }),
    );
    const dataDir = join(process.env.MICA_HOME!, 'plugin-data', 'user.hello');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'data.json'), '{ 半截');

    expect(getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello')?.status).toEqual([
      { key: 'service', label: '外部服务', type: 'text', value: null, tone: null },
    ]);
  });

  /*
   * attention 是「有一件事等人点一下」：侧栏 Plugins 入口与插件卡片上的那枚提示点，
   * 由插件写在自己 data.json 里——只有它知道现在还剩什么要人动手。宿主只做归一化，
   * 动作必须来自清单声明，否则一个插件就能让别处的按钮出现在自己的卡片上。
   */
  it('surfaces a pending attention with the action it names', () => {
    writeUserPlugin({
      actions: [{ key: 'sync-page', label: '更新页面' }],
      status: [{ key: 'page', label: '页面版本', type: 'text' }],
    });
    writePluginData({
      page: { text: '落后', tone: 'warn' },
      attention: { text: '手机端页面落后', action: 'sync-page' },
    });

    expect(getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello')?.attention).toEqual({
      text: '手机端页面落后',
      tone: 'warn',
      action: 'sync-page',
    });
  });

  it('drops an action the manifest never declared but keeps the text', () => {
    writeUserPlugin({ status: [{ key: 'page', label: '页面版本', type: 'text' }] });
    writePluginData({ attention: { text: '手机端页面落后', action: 'rm-rf' } });

    expect(getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello')?.attention).toEqual({
      text: '手机端页面落后',
      tone: 'warn',
      action: null,
    });
  });

  it('treats a cleared / malformed attention as none', () => {
    writeUserPlugin({ status: [{ key: 'page', label: '页面版本', type: 'text' }] });
    writePluginData({ attention: { text: '', tone: 'warn' } });
    expect(getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello')?.attention).toBeNull();

    writePluginData({ attention: { text: '已经好了', tone: 'ok' } });
    expect(getPluginsDetails().plugins.find((entry) => entry.id === 'user.hello')?.attention).toBeNull();
  });
});

function writeUserPlugin(manifest: Record<string, unknown>): void {
  const pluginDir = join(process.env.MICA_HOME!, 'plugins', 'hello');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'index.js'), 'export default () => {};\n');
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'hello', name: 'Hello', version: '1.0.0', main: 'index.js', ...manifest }),
  );
}

function writePluginData(data: Record<string, unknown>): void {
  const dataDir = join(process.env.MICA_HOME!, 'plugin-data', 'user.hello');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'data.json'), JSON.stringify(data));
}

describe('setPluginEnabled', () => {
  it('persists the disabled list and reports it on the next read', () => {
    const details = setPluginEnabled('todo', false);

    expect(details.plugins.find((plugin) => plugin.id === 'todo')?.state).toBe('disabled');
    expect(getPluginsDetails().plugins.find((plugin) => plugin.id === 'todo')?.state).toBe('disabled');

    expect(setPluginEnabled('todo', true).plugins.find((plugin) => plugin.id === 'todo')?.state).toBe('enabled');
  });
});

describe('plugin llm model settings', () => {
  const main = {
    providerId: 'main',
    baseUrl: 'https://main.test/v1',
    apiKey: 'main-key',
    protocol: 'openai_chat_completions' as const,
    model: 'session-model',
    headers: {},
  };
  const providers = [{ id: 'main', models: ['session-model', 'mini'] }];
  const defaultModel = { summary: '默认模型 · Chat Completions · session-model', available: true };
  const values = {
    useDefaultModel: 'true',
    provider: 'old',
    model: 'inactive-model',
  };

  it('describes the default model even when a custom selection is still stored', () => {
    vi.spyOn(micaConfig, 'readDefaultModelInfo').mockReturnValue(defaultModel);
    vi.spyOn(micaConfig, 'readEnabledProviderModels').mockReturnValue(providers);

    const details = setPluginSettings('session-rename', values);

    expect(details.plugins.find((plugin) => plugin.id === 'session-rename')?.llm).toMatchObject({
      summary: '默认模型 · Chat Completions · session-model',
      configured: true,
      providers,
    });
  });

  it('probes the default model rather than the hidden custom selection', async () => {
    const active = vi.spyOn(micaConfig, 'readActiveProviderConfig').mockReturnValue(main);
    const probe = vi.spyOn(micaAgent, 'probeModelConnection').mockResolvedValue({
      ok: true,
      message: 'ok',
      model: main.model,
      latencyMs: 1,
    });

    await testPluginLlm('session-rename', values);

    expect(active).toHaveBeenCalledWith();
    expect(probe).toHaveBeenCalledWith({
      baseUrl: main.baseUrl,
      apiKey: main.apiKey,
      protocol: main.protocol,
      headers: main.headers,
      model: main.model,
    });
  });

  it('probes the selected provider and model when not following the default model', async () => {
    const active = vi.spyOn(micaConfig, 'readActiveProviderConfig').mockReturnValue({
      ...main,
      providerId: 'main',
      model: 'mini',
    });
    const probe = vi.spyOn(micaAgent, 'probeModelConnection').mockResolvedValue({
      ok: true,
      message: 'ok',
      model: 'mini',
      latencyMs: 1,
    });

    await testPluginLlm('session-rename', { useDefaultModel: 'false', provider: 'main', model: 'mini' });

    expect(active).toHaveBeenCalledWith({ providerId: 'main', model: 'mini' });
    expect(probe).toHaveBeenCalledWith({
      baseUrl: main.baseUrl,
      apiKey: main.apiKey,
      protocol: main.protocol,
      headers: main.headers,
      model: 'mini',
    });
  });

  it('describes the selected provider and model when not following the default model', () => {
    vi.spyOn(micaConfig, 'readEnabledProviderModels').mockReturnValue(providers);

    const details = setPluginSettings('session-rename', {
      useDefaultModel: 'false',
      provider: 'main',
      model: 'mini',
    });

    expect(details.plugins.find((plugin) => plugin.id === 'session-rename')?.llm).toMatchObject({
      summary: 'main · mini',
      configured: true,
      providers,
    });
  });
});

function mkTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mica-config-plugins-'));
  tempDirectories.push(directory);
  return directory;
}
