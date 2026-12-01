import { describe, expect, it } from 'vitest';
import { officialPluginIds, officialPluginManifests } from './manifests.js';

describe('official plugin manifests', () => {
  it('keeps ids unique', () => {
    expect(officialPluginIds.size).toBe(officialPluginManifests.length);
  });

  it('ships one headless background service and one credential form for JSON sync and device registration', () => {
    const plugin = officialPluginManifests.find(({ id }) => id === 'cloud-sync');
    expect(plugin).toMatchObject({
      name: 'mica-cloud',
      desktopComposer: true,
      desktopBackground: true,
      // 没有远程会话页面，只剩输入框里的设备列表和后台注册。
      desktopPage: null,
      desktopLauncher: null,
    });
    expect(plugin?.settings?.map(({ key }) => key)).toEqual(['serverUrl', 'password', 'machineName', 'syncEnabled']);
    expect(plugin?.settings?.find(({ key }) => key === 'syncEnabled')).toMatchObject({ type: 'switch', default: 'true' });
    // 设备注册跟着凭据走：没有「连接 / 断开」动作。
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
