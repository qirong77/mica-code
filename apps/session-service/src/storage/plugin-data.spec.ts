import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './index.js';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('plugin data', () => {
  it('stores isolated state and overrides with version CAS', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-data-'));
    roots.push(root);
    const a = await openUserDatabase(root, 'a');
    const b = await openUserDatabase(root, 'b');
    a.sessions.createSession({ id: 's' });
    b.sessions.createSession({ id: 's' });
    expect((await a.pluginData.get('s', 'p', 'overrides')).value).toEqual({});
    expect((await a.pluginData.put('s', 'p', 'overrides', { theme: 'dark' }, 0)).version).toBe(1);
    expect(() => a.pluginData.put('s', 'p', 'overrides', {}, 0)).toThrow();
    expect((await b.pluginData.get('s', 'p', 'overrides')).value).toEqual({});
    a.close();
    b.close();
  });
  it('rejects oversized and non-JSON values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-data-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'a');
    db.sessions.createSession({ id: 's' });
    expect(() => db.pluginData.put('s', 'p', 'state', 'x'.repeat(64 * 1024), 0)).toThrow();
    expect(() => db.pluginData.put('s', 'p', 'state', new Date(), 0)).toThrow();
    db.close();
  });
});
