import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './index';
import { SettingsRevisionConflictError } from './settings';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));
async function db() { const root = await mkdtemp(join(tmpdir(), 'mica-settings-')); roots.push(root); return openUserDatabase(root, 'u'); }
describe('app settings storage', () => {
  it('reads missing values, versions writes, logs changes, and survives reopen', async () => {
    const first = await db();
    expect(await first.settings.getSetting('config')).toEqual({ key: 'config', revision: 0, value: null, updatedAt: 0 });
    expect((await first.settings.putSetting('config', { z: 1, a: true })).revision).toBe(1);
    expect((await first.settings.putSetting('config', { a: false }, 1)).revision).toBe(2);
    expect(first.sessions.listChanges().filter((c) => c.entityType === 'settings')).toHaveLength(2);
    expect(() => first.settings.putSetting('config', {}, 1)).toThrow(SettingsRevisionConflictError);
    expect((await first.settings.getSetting('config')).value).toEqual({ a: false });
    const path = first.path; first.close();
    const second = await openUserDatabase(join(path, '../..', '..'), 'u');
    expect((await second.settings.getSetting('config')).value).toEqual({ a: false });
    second.close();
  });
});
