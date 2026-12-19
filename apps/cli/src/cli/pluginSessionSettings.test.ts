import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { micaConfig } from '@packages/mica-config/index.js';
import { pluginLlmSettingFields, type PluginLlmSpec, type PluginSettingField } from '@packages/mica-plugin/index.js';
import { applyPluginSessionSettings, listPluginSessionSettings } from './pluginSessionSettings.js';

const DEMO_SETTING_FIELDS: PluginSettingField[] = [
  { key: 'enabled', label: '启用', type: 'switch', default: 'true', perSession: true },
  {
    key: 'threshold',
    label: '阈值',
    type: 'number',
    default: '300',
    min: 150,
    max: 1000,
    perSession: true,
  },
  { key: 'apiKey', label: 'Key', type: 'password', default: '' },
];

const WEB_SEARCH_FIELDS: PluginSettingField[] = [{ key: 'url', label: '地址', type: 'text', default: '' }];

let configDir = '';

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'mica-plugin-session-settings-'));
  mkdirSync(join(configDir, 'plugin-settings'), { recursive: true });
  // 全局设置文件：会话面板必须显示这份值，而不是字段默认值。
  writeFileSync(
    join(configDir, 'plugin-settings', 'session-compact.json'),
    JSON.stringify({ threshold: '400' }),
    'utf-8',
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(configDir, { recursive: true, force: true });
});

type StubPlugin = {
  id: string;
  name: string;
  manifest: {
    settings?: PluginSettingField[];
    llm?: PluginLlmSpec | null;
    desktopPanel?: { label: string; roles: string[] } | null;
  };
};

const basePlugins: StubPlugin[] = [
  { id: 'session-compact', name: 'Auto Compact', manifest: { settings: DEMO_SETTING_FIELDS } },
  { id: 'web-search', name: 'Web Search', manifest: { settings: WEB_SEARCH_FIELDS } },
];

function createHost(
  initial: Record<string, Record<string, string>> = {},
  options: { role?: string; plugins?: StubPlugin[]; panelIds?: string[] } = {},
) {
  const store: Record<string, Record<string, string>> = { ...initial };
  const plugins = options.plugins ?? basePlugins;
  const panelIds = new Set(options.panelIds ?? []);
  return {
    store,
    configDir,
    plugins: { list: () => plugins },
    panels: { get: (pluginId: string) => (panelIds.has(pluginId) ? {} : null) },
    agent: {
      role: options.role ?? 'default',
      getSnapshot: () => ({ model: 'gpt-5', providerId: 'openai' }),
      getPluginSessionSettings: (pluginId: string) => store[pluginId],
      setPluginSessionSettings: (pluginId: string, value: Record<string, string> | undefined) => {
        if (value) store[pluginId] = value;
        else delete store[pluginId];
      },
    },
  } as never as Parameters<typeof listPluginSessionSettings>[0] & {
    store: Record<string, Record<string, string>>;
  };
}

describe('listPluginSessionSettings', () => {
  it('只列出声明了 perSession 的插件，并且带上全局设置的值', () => {
    const list = listPluginSessionSettings(createHost());
    expect(list.map((entry) => entry.id)).toEqual(['session-compact']);
    expect(list[0].fields.map((field) => field.key)).toEqual(['enabled', 'threshold']);
    // 全局文件里 threshold=400：显示默认值 300 就意味着「读不到用户配的那份」。
    expect(list[0].values.threshold).toBe('400');
    expect(list[0].values.enabled).toBe('true');
  });

  it('会话覆盖压在全局设置之上，并单独暴露改过的键', () => {
    const list = listPluginSessionSettings(createHost({ 'session-compact': { threshold: '900' } }));
    expect(list[0].values.threshold).toBe('900');
    expect(list[0].overrides).toEqual({ threshold: '900' });
  });

  it('插件表缺失时返回空列表，不抛错', () => {
    expect(listPluginSessionSettings({ agent: {} as never })).toEqual([]);
  });

  it('模型接口默认跟随默认模型，并带上可选服务商，配置页与会话设置因此能共用同一块面板', () => {
    const plugins: StubPlugin[] = [
      {
        id: 'session-rename',
        name: 'Auto Session Rename',
        manifest: {
          settings: pluginLlmSettingFields({ label: '起标题模型' }),
          llm: { label: '起标题模型' },
        },
      },
    ];
    vi.spyOn(micaConfig, 'readDefaultModelInfo').mockReturnValue({
      summary: '默认模型 · Chat Completions · gpt-5',
      available: true,
    });
    vi.spyOn(micaConfig, 'readEnabledProviderModels').mockReturnValue([
      { id: 'openai', models: ['gpt-5', 'gpt-5-mini'] },
    ]);
    // 每个声明 llm 的插件都有这个开关：打开就跟着配置页的默认模型走。
    const list = listPluginSessionSettings(createHost({}, { plugins }));
    expect(list[0].llm).toMatchObject({
      label: '起标题模型',
      configured: true,
      summary: '默认模型 · Chat Completions · gpt-5',
      providers: [{ id: 'openai', models: ['gpt-5', 'gpt-5-mini'] }],
    });
  });

  it('关掉跟随默认模型后摘要改成选定的服务商与模型', () => {
    const plugins: StubPlugin[] = [
      {
        id: 'session-rename',
        name: 'Auto Session Rename',
        manifest: { settings: pluginLlmSettingFields({}), llm: {} },
      },
    ];
    vi.spyOn(micaConfig, 'readEnabledProviderModels').mockReturnValue([{ id: 'openai', models: ['mini'] }]);
    const list = listPluginSessionSettings(
      createHost(
        { 'session-rename': { useDefaultModel: 'false', provider: 'openai', model: 'mini' } },
        { plugins },
      ),
    );
    expect(list[0].llm).toMatchObject({ configured: true, summary: 'openai · mini' });
  });

  it('没有声明 llm 的插件不带模型配置', () => {
    expect(listPluginSessionSettings(createHost())[0].llm).toBeNull();
  });

  it('没有会话字段但有面板的插件也会出现，带上开关面板的文案', () => {
    const list = listPluginSessionSettings(
      createHost(
        {},
        {
          plugins: [
            ...basePlugins,
            {
              id: 'sample-plugin',
              name: 'Sample Plugin',
              manifest: { desktopPanel: { label: '示例面板', roles: [] } },
            },
          ],
          panelIds: ['sample-plugin'],
        },
      ),
    );
    expect(list.map((entry) => entry.id)).toEqual(['session-compact', 'sample-plugin']);
    expect(list[1].fields).toEqual([]);
    expect(list[1].panel).toEqual({ label: '示例面板' });
    // 没有会话字段就没有覆盖，界面不该显示「仅本会话」
    expect(list[1].overrides).toEqual({});
  });

  it('清单声明了面板但插件没注册处理器时不出现：那个按钮点不开', () => {
    const list = listPluginSessionSettings(
      createHost(
        {},
        {
          plugins: [
            {
              id: 'sample-plugin',
              name: 'Sample Plugin',
              manifest: { desktopPanel: { label: '示例面板', roles: [] } },
            },
          ],
          panelIds: [],
        },
      ),
    );
    expect(list).toEqual([]);
  });

  it('面板的角色门槛按当前会话角色判定', () => {
    const plugins = [{ id: 'ops', name: 'Ops', manifest: { desktopPanel: { label: '运维', roles: ['需求开发'] } } }];
    expect(listPluginSessionSettings(createHost({}, { plugins, panelIds: ['ops'], role: '需求开发' }))).toHaveLength(1);
    expect(listPluginSessionSettings(createHost({}, { plugins, panelIds: ['ops'], role: 'default' }))).toEqual([]);
  });
});

describe('applyPluginSessionSettings', () => {
  it('写入合法值时只存改过的键', () => {
    const host = createHost();
    const result = applyPluginSessionSettings(host, {
      pluginId: 'session-compact',
      values: { threshold: '800' },
    });
    expect(result).toEqual({ ok: true });
    expect(host.store['session-compact']).toEqual({ threshold: '800' });
  });

  it('null 表示退回跟随全局设置', () => {
    const host = createHost({ 'session-compact': { threshold: '800', enabled: 'false' } });
    const result = applyPluginSessionSettings(host, {
      pluginId: 'session-compact',
      values: { threshold: null },
    });
    expect(result).toEqual({ ok: true });
    expect(host.store['session-compact']).toEqual({ enabled: 'false' });
  });

  it('全部退回后不留空对象', () => {
    const host = createHost({ 'session-compact': { enabled: 'false' } });
    applyPluginSessionSettings(host, { pluginId: 'session-compact', values: { enabled: null } });
    expect(host.store['session-compact']).toBeUndefined();
  });

  it('越界值整条拒绝，一个键都不写', () => {
    const host = createHost();
    const result = applyPluginSessionSettings(host, {
      pluginId: 'session-compact',
      values: { threshold: '10' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues?.map((issue) => issue.key)).toEqual(['threshold']);
    expect(host.store['session-compact']).toBeUndefined();
  });

  it('拒绝未声明的键：否则拼错的键会静默不生效', () => {
    const result = applyPluginSessionSettings(createHost(), {
      pluginId: 'session-compact',
      values: { thresold: '800' },
    });
    expect(result.ok).toBe(false);
  });

  it('拒绝没有 perSession 字段的插件与未知插件', () => {
    expect(applyPluginSessionSettings(createHost(), { pluginId: 'web-search', values: {} }).ok).toBe(false);
    expect(applyPluginSessionSettings(createHost(), { pluginId: 'nope', values: {} }).ok).toBe(false);
  });

  it('允许先关掉「跟随默认模型」再选服务商与模型：未填只算待配置，不算非法值', () => {
    const plugins: StubPlugin[] = [
      {
        id: 'llm-plugin',
        name: 'LLM Plugin',
        manifest: { settings: pluginLlmSettingFields({}), llm: {} },
      },
    ];
    const host = createHost({}, { plugins });
    const result = applyPluginSessionSettings(host, {
      pluginId: 'llm-plugin',
      values: { useDefaultModel: 'false' },
    });
    expect(result).toEqual({ ok: true });
    expect(host.store['llm-plugin']).toEqual({ useDefaultModel: 'false' });
  });

  it('values 不是对象时明确报错', () => {
    expect(applyPluginSessionSettings(createHost(), { pluginId: 'session-compact', values: [] }).ok).toBe(false);
  });
});
