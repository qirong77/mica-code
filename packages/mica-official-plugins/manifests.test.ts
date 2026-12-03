import { describe, expect, it } from 'vitest';
import { officialPluginIds, officialPluginManifests } from './manifests.js';

describe('official plugin manifests', () => {
  it('keeps ids unique', () => {
    expect(officialPluginIds.size).toBe(officialPluginManifests.length);
  });

  it('ships mica-server as a settings form with a saved-settings connection check', () => {
    const plugin = officialPluginManifests.find(({ id }) => id === 'mica-server');
    expect(plugin).toMatchObject({
      name: 'mica-server',
      desktopComposer: false,
      desktopEntry: null,
      desktopPage: null,
      desktopLauncher: null,
      status: [],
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
    expect(officialPluginIds.has('cloud-sync')).toBe(false);
    expect(officialPluginManifests.some(({ name }) => name === 'mica-cloud')).toBe(false);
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
  it('does not register the removed task delivery plugin', () => {
    expect(officialPluginIds.has('task-delivery')).toBe(false);
  });
  it('does not register the removed voice input plugin', () => {
    expect(officialPluginIds.has('voice-input')).toBe(false);
  });
  it('does not register the removed context handoff plugin', () => {
    expect(officialPluginIds.has('context-handoff')).toBe(false);
  });
  it('does not register the removed video plugin', () => {
    expect(officialPluginIds.has('video')).toBe(false);
  });
});
