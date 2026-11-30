import { describe, expect, it } from 'vitest';
import { officialPluginIds, officialPluginManifests } from './manifests.js';

describe('official plugin manifests', () => {
  it('keeps ids unique', () => {
    expect(officialPluginIds.size).toBe(officialPluginManifests.length);
  });

  it('ships one background launcher and one credential form for sync and workspaces', () => {
    expect(officialPluginIds.has('remote-workspace')).toBe(false);
    const plugin = officialPluginManifests.find(({ id }) => id === 'cloud-sync');
    expect(plugin).toMatchObject({
      name: 'mica-cloud', desktopComposer: true, desktopPage: { title: '远程工作区' },
      desktopLauncher: { title: 'mica-cloud', background: true },
    });
    expect(plugin?.settings?.map(({ key }) => key)).toEqual(['serverUrl', 'password', 'syncEnabled', 'remoteWorkspaces']);
    expect(plugin?.settings?.find(({ key }) => key === 'syncEnabled')).toMatchObject({ type: 'switch', default: 'true' });
    expect(plugin?.actions?.map(({ key }) => key)).toEqual(['connect', 'disconnect']);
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
});
