import { describe, expect, it } from 'vitest';
import { officialPluginIds, officialPluginManifests } from './manifests.js';

describe('official plugin manifests', () => {
  it('keeps ids unique', () => {
    expect(officialPluginIds.size).toBe(officialPluginManifests.length);
  });

  it('ships one headless background service and one credential form for sync and device connection', () => {
    expect(officialPluginIds.has('remote-workspace')).toBe(false);
    const plugin = officialPluginManifests.find(({ id }) => id === 'cloud-sync');
    expect(plugin).toMatchObject({
      name: 'mica-cloud',
      desktopComposer: true,
      desktopBackground: true,
      // 远程工作区整页已经删掉：只剩输入框里的「设备」弹层和后台连接。
      desktopPage: null,
      desktopLauncher: null,
    });
    expect(plugin?.settings?.map(({ key }) => key)).toEqual(['serverUrl', 'password', 'machineName', 'syncEnabled']);
    expect(plugin?.settings?.find(({ key }) => key === 'syncEnabled')).toMatchObject({ type: 'switch', default: 'true' });
    // 工作区连接跟着凭据走：没有「连接 / 断开」动作。
    expect(plugin?.actions).toEqual([]);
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
