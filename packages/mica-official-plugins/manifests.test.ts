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
      { key: 'runtimeUrl', type: 'text', format: 'url', default: '' },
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
});
