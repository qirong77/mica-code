import { describe, expect, it } from 'vitest';
import { officialPluginIds, officialPluginManifests } from './manifests.js';

describe('official plugin manifests', () => {
  it('keeps ids unique', () => {
    expect(officialPluginIds.size).toBe(officialPluginManifests.length);
  });

  it('ships mica-server as the owner of account-level computer selection', () => {
    const plugin = officialPluginManifests.find(({ id }) => id === 'mica-server');
    expect(plugin).toMatchObject({
      name: 'mica-server',
      desktopComposer: true,
      web: true,
      desktopEntry: null,
      desktopPage: null,
      desktopLauncher: null,
      status: [{ key: 'connection', label: '连接状态', type: 'text', live: true }],
      actions: [{ key: 'connect', requiresSavedSettings: true }],
    });
    expect(plugin?.desktopBackground).toBeUndefined();
    expect(plugin?.settings).toMatchObject([
      { key: 'serverUrl', type: 'text', format: 'url', default: '' },
      {
        key: 'machineName',
        type: 'select',
        optionsAction: 'machines',
        createAction: 'create-machine'
      },
    ]);
  });

  it('keeps Connections as a LAN address book and removes it from composer controls', () => {
    const plugin = officialPluginManifests.find(({ id }) => id === 'connections');
    expect(plugin).toMatchObject({
      desktopComposer: false,
      desktopEntry: { label: 'Connections' },
      desktopClientData: true,
    });
  });

  it('declares a version, description and entry for every plugin', () => {
    for (const manifest of officialPluginManifests) {
      expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(manifest.description.trim()).not.toBe('');
      expect(manifest.main.trim()).not.toBe('');
      expect(manifest.apiVersion).toBe(1);
    }
  });

  it('ships at least the todo plugin', () => {
    expect([...officialPluginIds]).toContain('todo');
  });

  it('keeps fast, strong and model compaction as separate explicit modes', () => {
    const plugin = officialPluginManifests.find(({ id }) => id === 'session-compact');
    expect(plugin?.desktopSessionMenu).toMatchObject([
      { label: '快速压缩', action: 'compact', icon: 'eraser' },
      { label: '快速强力压缩', action: 'compact-strong', icon: 'archive' },
      { label: '模型压缩', action: 'compact-model', icon: 'brain' },
    ]);
    expect(plugin?.llm).toMatchObject({ label: '压缩摘要模型' });
    expect(plugin?.settings.map((field) => field.key)).toEqual(
      expect.arrayContaining(['useDefaultModel', 'provider', 'model']),
    );
    expect(plugin?.settings).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'modelCompactThreshold' })]),
    );
  });
});
