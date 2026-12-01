import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncServer } from '../../apps/sync/server/src/server.js';
import { createSessionProjectsStore } from '../../apps/desktop/src/host/session-projects-store.js';
import { createGroup, deleteGroup, renameGroup, setAssignment } from '../../apps/desktop/src/host/session-projects.js';
import { PROJECTS_SYNC_KEY } from '../../apps/desktop/src/host/session-projects-sync.js';
import { createSealedSyncClient as createSyncClient } from './sealed-client.js';
import { deriveSpaceKeys, sha256Hex } from './crypto.js';
import { createDocumentTracker } from './documents.js';
import * as documents from './documents.js';
import { acquireSessionTurnLease } from '@packages/mica-session/sessionStore.js';
import { syncOnce, type SyncDeps } from './engine.js';
import { emptyState, type SyncState } from './types.js';

/**
 * 两台「电脑」= 两个隔离的 MICA_HOME + 一个真实 HTTP 服务端。
 *
 * 这里刻意不模拟网络：用真的 node:http、真的 fetch、真的落盘。同步最容易错的地方
 * 是「谁的内容赢」和「哪些文件不该动」，这两件事只有跑完整链路才看得出来。
 */
const MACHINE_A = '11111111-2222-4333-8444-555555555555';
const MACHINE_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PASSPHRASE = 'test-passphrase-1234';

let serverRoot: string;
let close: () => Promise<void>;
let serverUrl: string;
const homes: string[] = [];

beforeEach(async () => {
  serverRoot = mkdtempSync(join(tmpdir(), 'mica-sync-server-'));
  writeFileSync(join(serverRoot, 'authorized-accounts'), deriveSpaceKeys(PASSPHRASE, 'default').accountId);
  const { server } = createSyncServer({ dataDirectory: serverRoot });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  serverUrl = `http://127.0.0.1:${address.port}`;
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  await close?.();
  rmSync(serverRoot, { recursive: true, force: true });
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(name: string): string {
  const home = mkdtempSync(join(tmpdir(), `mica-sync-${name}-`));
  homes.push(home);
  return home;
}

function put(home: string, key: string, content: string, mtimeMs?: number): void {
  const path = join(home, key);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  if (mtimeMs !== undefined) utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

function read(home: string, key: string): string {
  return readFileSync(join(home, key), 'utf8');
}


function makeRunner(home: string, machineId: string, passphrase = PASSPHRASE) {
  const keys = deriveSpaceKeys(passphrase, 'default');
  const client = createSyncClient({ serverUrl, token: keys.token, encryptionKey: keys.encryptionKey });
  let state: SyncState = emptyState({ machineId, serverUrl, spaceId: 'default' });
  return {
    client,
    get state() {
      return state;
    },
    async sync(overrides: Partial<SyncDeps> = {}) {
      const result = await syncOnce({
        home,
        state,
        client,
        machineId,
        machineName: machineId === MACHINE_A ? 'MacBook A' : 'MacBook B',
        ...overrides,
      });
      state = result.state;
      return result.report;
    },
  };
}

describe('desktop Projects documents', () => {
  function desktop(name: string, machineId: string) {
    const home = makeHome(`${name}-home`);
    const userData = makeHome(`${name}-desktop`);
    const changed = vi.fn();
    const store = createSessionProjectsStore({ directory: () => userData, changed });
    const runner = makeRunner(home, machineId);
    const sync = (overrides?: Partial<SyncDeps>) => runner.sync({ managedDocuments: store.documents, ...overrides });
    return { home, userData, changed, store, runner, sync };
  }

  it('syncs existing nested Projects, membership and order while leaving each desktop’s pins and cwd alone', async () => {
    const a = desktop('projects-a', MACHINE_A);
    const b = desktop('projects-b', MACHINE_B);
    const session = JSON.stringify({ id: 'alpha', originMachineId: MACHINE_A, cwd: '/machine-a/repo', turnState: 'completed' });
    put(a.home, 'sessions/alpha.json', session);
    put(a.home, 'sessions/delayed.json', JSON.stringify({ id: 'delayed', turnState: 'running' }));
    put(a.userData, 'session-projects.json', JSON.stringify({
      version: 1, groups: [{ id: 'root', name: 'A' }, { id: 'child', name: 'Child', parentId: 'root' }],
      assignments: { alpha: 'child', delayed: 'child' },
    }));
    put(a.userData, 'session-sort.json', '{"pinned":["a-pin"],"project:child":["delayed","alpha"]}');
    put(a.userData, 'session-pins.json', '{"a-pin":1}');
    put(b.userData, 'session-projects.json', JSON.stringify({
      version: 1, groups: [{ id: 'other', name: 'B' }], assignments: { beta: 'other' },
    }));
    put(b.userData, 'session-sort.json', '{"pinned":["b-pin"]}');
    put(b.userData, 'session-pins.json', '{"alpha":2}');

    expect(await a.sync()).toMatchObject({ outcome: 'ok', uploaded: 2 });
    expect(await b.sync()).toMatchObject({ outcome: 'ok', downloaded: 2, uploaded: 1, conflicts: 0 });
    expect(b.changed).toHaveBeenCalledTimes(1);
    expect(b.store.list().groups).toMatchObject([
      { id: 'root', parentId: null }, { id: 'child', parentId: 'root' }, { id: 'other', parentId: null },
    ]);
    expect(b.store.list().assignments).toEqual({ alpha: 'child', delayed: 'child', beta: 'other' });
    expect(b.store.listSort()).toMatchObject({ pinned: ['b-pin'], 'project:child': ['delayed', 'alpha'] });
    expect(read(b.userData, 'session-pins.json')).toBe('{"alpha":2}');
    expect(read(b.home, 'sessions/alpha.json')).toBe(session);
    const cloudProjects = await b.runner.client.getDocument(PROJECTS_SYNC_KEY);
    const projection = Buffer.from(cloudProjects!.content!, 'base64').toString('utf8');
    expect(projection).not.toMatch(/a-pin|b-pin|machine-a|originMachineId/);
    expect(() => read(b.home, 'sessions/delayed.json')).toThrow();
    expect(() => read(b.home, PROJECTS_SYNC_KEY)).toThrow();
    await a.sync();
    expect(a.store.list()).toEqual(b.store.list());
    expect(a.store.listSort().pinned).toEqual(['a-pin']);
    expect(await a.sync()).toMatchObject({ uploaded: 0, downloaded: 0 });
    expect(await b.sync()).toMatchObject({ uploaded: 0, downloaded: 0 });
  });

  it('merges offline edits by ID, preserves an independent reorder and does not resurrect a removed group', async () => {
    const a = desktop('edit-a', MACHINE_A);
    const b = desktop('edit-b', MACHINE_B);
    a.store.update((current: ReturnType<typeof createGroup>) => {
      let projects = createGroup(current, { id: 'root', name: 'A' });
      projects = createGroup(projects, { id: 'gone', name: 'To remove' });
      for (const id of ['alpha', 'beta', 'gamma']) projects = setAssignment(projects, id, 'root');
      return setAssignment(projects, 'unfiled', 'gone');
    });
    a.store.setSort('project:root', ['alpha', 'beta', 'gamma']);
    await a.sync();
    await b.sync();

    a.store.update((current: ReturnType<typeof createGroup>) => deleteGroup(renameGroup(current, 'root', 'Renamed'), 'gone'));
    a.store.setSort('project:root', ['gamma', 'beta', 'alpha']);
    b.store.update((current: ReturnType<typeof createGroup>) => {
      const next = createGroup(current, { id: 'new', name: 'Independent', parentId: 'gone' });
      return setAssignment(next, 'delta', 'root');
    });
    b.store.setSort('project:root', ['alpha', 'beta', 'gamma', 'delta']);
    await a.sync();
    expect(await b.sync()).toMatchObject({ outcome: 'ok', uploaded: 1, conflicts: 1 });
    const conflicts = findFiles(join(b.home, 'backups', 'cloud-sync-conflicts', PROJECTS_SYNC_KEY));
    expect(conflicts).toHaveLength(2);
    await a.sync();
    expect(a.store.list()).toEqual(b.store.list());
    expect(a.store.list().groups).toMatchObject([{ id: 'root', name: 'Renamed' }, { id: 'new', parentId: null }]);
    expect(a.store.list().assignments).toEqual({ alpha: 'root', beta: 'root', gamma: 'root', delta: 'root' });
    expect(a.store.listSort()['project:root']).toEqual(['gamma', 'beta', 'alpha', 'delta']);
  });

  it('会话在两个分组之间移动会同步到另一台', async () => {
    const a = desktop('move-a', MACHINE_A);
    const b = desktop('move-b', MACHINE_B);
    a.store.update((current: ReturnType<typeof createGroup>) => {
      let projects = createGroup(current, { id: 'g1', name: 'G1' });
      projects = createGroup(projects, { id: 'g2', name: 'G2' });
      return setAssignment(setAssignment(projects, 'alpha', 'g1'), 'beta', 'g2');
    });
    put(a.home, 'sessions/alpha.json', JSON.stringify({ id: 'alpha', turnState: 'completed' }));
    put(a.home, 'sessions/beta.json', JSON.stringify({ id: 'beta', turnState: 'completed' }));
    expect(await a.sync()).toMatchObject({ outcome: 'ok' });
    expect(await b.sync()).toMatchObject({ outcome: 'ok' });
    expect(b.store.list().assignments).toEqual({ alpha: 'g1', beta: 'g2' });

    // 在 B 上把 alpha 从 G1 拖到 G2：归属随 Projects 文档回到 A。
    b.store.update((current: ReturnType<typeof createGroup>) => setAssignment(current, 'alpha', 'g2'));
    expect(await b.sync()).toMatchObject({ outcome: 'ok' });
    expect(await a.sync()).toMatchObject({ outcome: 'ok' });
    expect(a.store.list().assignments).toEqual({ alpha: 'g2', beta: 'g2' });
    expect(a.store.list()).toEqual(b.store.list());
  });

  it('finds the Projects document after an older client advanced its cursor', async () => {
    const a = desktop('upgrade-a', MACHINE_A);
    const b = desktop('upgrade-b', MACHINE_B);
    a.store.update((current: ReturnType<typeof createGroup>) => createGroup(current, { id: 'root', name: 'A' }));
    await a.sync();
    await b.runner.sync();
    expect(b.runner.state.cursor).toBeGreaterThan(0);
    expect(b.store.list().groups).toEqual([]);
    expect(await b.sync()).toMatchObject({ outcome: 'ok', downloaded: 1, uploaded: 0 });
    expect(b.store.list()).toEqual(a.store.list());
  });

  it('applies a cloud tombstone without re-uploading an empty Projects document', async () => {
    const a = desktop('delete-a', MACHINE_A);
    const b = desktop('delete-b', MACHINE_B);
    a.store.update((current: ReturnType<typeof createGroup>) => createGroup(current, { id: 'root', name: 'A' }));
    await a.sync();
    await b.sync();
    const baseline = b.runner.state.documents[PROJECTS_SYNC_KEY]!;
    expect(await b.runner.client.deleteDocument({
      key: PROJECTS_SYNC_KEY, kind: 'config', machineId: MACHINE_A,
      baseVersion: baseline.version, updatedAt: new Date().toISOString(), size: 0, hash: '', deleted: true
    })).toMatchObject({ ok: true });
    expect(await b.sync()).toMatchObject({ outcome: 'ok', deleted: 1, uploaded: 0 });
    expect(b.store.list().groups).toEqual([]);
    expect(() => read(b.userData, 'session-projects.json')).toThrow();
    expect(await b.sync()).toMatchObject({ uploaded: 0, downloaded: 0 });
  });

  it('does not overwrite a local edit made during a pull or accept a bad cloud projection', async () => {
    const a = desktop('race-a', MACHINE_A);
    const b = desktop('race-b', MACHINE_B);
    a.store.update((current: ReturnType<typeof createGroup>) => createGroup(current, { id: 'root', name: 'A' }));
    await a.sync();
    const client = b.runner.client;
    expect(await b.sync({ client: { ...client, async getDocument(key) {
      b.store.update((current: ReturnType<typeof createGroup>) => createGroup(current, { id: 'local', name: 'B' }));
      return client.getDocument(key);
    } } })).toMatchObject({ outcome: 'pending', downloaded: 0 });
    expect(b.store.list().groups.map((group) => group.id)).toEqual(['local']);
    expect(await b.sync()).toMatchObject({ outcome: 'ok', downloaded: 1, uploaded: 1 });

    const prior = read(b.userData, 'session-projects.json');
    const content = Buffer.from('{"version":42,"groups":[]}');
    const { version } = b.runner.state.documents[PROJECTS_SYNC_KEY]!;
    expect(await client.pushDocument({
      key: PROJECTS_SYNC_KEY, kind: 'config', machineId: MACHINE_A, baseVersion: version,
      updatedAt: new Date().toISOString(), size: content.length, hash: sha256Hex(content), content: content.toString('base64'),
    })).toMatchObject({ ok: true });
    expect(await b.sync()).toMatchObject({ outcome: 'error' });
    expect(read(b.userData, 'session-projects.json')).toBe(prior);
  });
});

describe('两台机器之间的同步', () => {
  it('A 写下的会话与配置会出现在 B', async () => {
    const a = makeHome('a1');
    const b = makeHome('b1');
    put(a, 'sessions/alpha.json', JSON.stringify({ id: 'alpha', turnState: 'completed', title: '来自 A' }));
    put(a, 'config.json', JSON.stringify({ provider: 'openai', apiKey: 'sk-secret-value' }));
    put(a, 'plugin-settings/web-search.json', JSON.stringify({ engine: 'searxng' }));
    // 这些永远不该离开本机。
    put(a, 'machine.json', JSON.stringify({ id: MACHINE_A }));
    put(a, 'remote-access.json', JSON.stringify({ token: 'local-gate' }));
    put(a, 'plugin-settings/cloud-sync.json', JSON.stringify({ accessKey: PASSPHRASE }));

    const runnerA = makeRunner(a, MACHINE_A);
    const reportA = await runnerA.sync();
    expect(reportA.outcome).toBe('ok');
    expect(reportA.uploaded).toBe(3);

    const runnerB = makeRunner(b, MACHINE_B);
    const reportB = await runnerB.sync();
    expect(reportB.downloaded).toBe(3);

    expect(read(b, 'sessions/alpha.json')).toBe(read(a, 'sessions/alpha.json'));
    expect(read(b, 'config.json')).toBe(read(a, 'config.json'));
    expect(read(b, 'plugin-settings/web-search.json')).toBe(read(a, 'plugin-settings/web-search.json'));
    // 机器身份、本机门禁、同步口令自己的配置都不跟着走。
    expect(() => read(b, 'machine.json')).toThrow();
    expect(() => read(b, 'remote-access.json')).toThrow();
    expect(() => read(b, 'plugin-settings/cloud-sync.json')).toThrow();
  });

  it('服务端只保存加密正文和同步元数据', async () => {
    const a = makeHome('a2');
    put(a, 'config.json', JSON.stringify({ apiKey: 'sk-plaintext-canary' }));
    put(a, 'sessions/secret.json', JSON.stringify({ id: 'secret', title: '绝密会话标题' }));
    await makeRunner(a, MACHINE_A).sync();

    const spills = findFiles(serverRoot).map((file) => readFileSync(file, 'utf8'));
    expect(spills.join('')).not.toContain('sk-plaintext-canary');
    expect(spills.join('')).not.toContain('绝密会话标题');
    expect(spills.some((text) => text.includes('config.json'))).toBe(true);
  });

  it('JSON 会话保留原始字节', async () => {
    const keys = deriveSpaceKeys(PASSPHRASE, 'default');
    const client = createSyncClient({ serverUrl, token: keys.token, encryptionKey: keys.encryptionKey });
    const content = Buffer.from('{"title":"保留现有会话"}');
    const home = makeHome('compressed');
    expect(await client.pushDocument({
      key: 'sessions/old.json',
      kind: 'session',
      size: content.length,
      hash: sha256Hex(content),
      machineId: MACHINE_A,
      updatedAt: new Date().toISOString(),
      baseVersion: 0,
      content: content.toString('base64'),
    })).toMatchObject({ ok: true });
    expect(await makeRunner(home, MACHINE_B).sync()).toMatchObject({ outcome: 'ok', downloaded: 1 });
    expect(readFileSync(join(home, 'sessions/old.json'))).toEqual(content);
  });

  it('B 的新会话回到 A（双向）', async () => {
    const a = makeHome('a3');
    const b = makeHome('b3');
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();

    put(b, 'sessions/beta.json', JSON.stringify({ id: 'beta', turnState: 'completed', title: '来自 B' }));
    await runnerB.sync();
    const reportA = await runnerA.sync();
    expect(reportA.downloaded).toBe(1);
    expect(read(a, 'sessions/beta.json')).toBe(read(b, 'sessions/beta.json'));
  });

  it('同一账号里多份文档各自更新都会被拉到（游标不能复用文档版本）', async () => {
    const a = makeHome('a3b');
    const b = makeHome('b3b');
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    put(a, 'sessions/one.json', '{"id":"one"}');
    put(a, 'sessions/two.json', '{"id":"two"}');
    await runnerA.sync();
    await runnerB.sync();

    // 两台机器各改一份不同的文档，版本号都会从 1 变 2。
    put(a, 'sessions/one.json', '{"id":"one","v":2}');
    put(b, 'sessions/two.json', '{"id":"two","v":2}');
    await runnerA.sync();
    await runnerB.sync();
    await runnerA.sync();
    await runnerB.sync();
    await runnerA.sync();

    expect(read(a, 'sessions/two.json')).toBe('{"id":"two","v":2}');
    expect(read(b, 'sessions/one.json')).toBe('{"id":"one","v":2}');
  });

  it('已经同步过的内容不会重复上传（哈希未变）', async () => {
    const a = makeHome('a4');
    put(a, 'sessions/stable.json', '{"id":"stable"}');
    const runner = makeRunner(a, MACHINE_A);
    expect((await runner.sync()).uploaded).toBe(1);
    const second = await runner.sync();
    expect(second.uploaded).toBe(0);
    expect(second.downloaded).toBe(0);
    expect(second.outcome).toBe('ok');
  });

  it('删除会传播成墓碑，而不是把文件又拉回来', async () => {
    const a = makeHome('a5');
    const b = makeHome('b5');
    put(a, 'sessions/gone.json', '{"id":"gone"}');
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    expect(read(b, 'sessions/gone.json')).toContain('gone');

    rmSync(join(a, 'sessions/gone.json'));
    const deleted = await runnerA.sync();
    expect(deleted.deleted).toBe(1);

    const pulled = await runnerB.sync();
    expect(pulled.deleted).toBe(1);
    expect(() => read(b, 'sessions/gone.json')).toThrow();
    // 再同步一轮不能把它「复活」。
    await runnerB.sync();
    await runnerA.sync();
    expect(() => read(a, 'sessions/gone.json')).toThrow();
  });

  it('删除是全局意图：离线改过的副本也不会把会话顶回来，只进删除备份', async () => {
    const a = makeHome('a-delete-wins');
    const b = makeHome('b-delete-wins');
    const key = 'sessions/delete-wins.json';
    put(a, key, JSON.stringify({ id: 'delete-wins', title: '原样' }));
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    // B 在没看到删除前改过这份会话，时间戳比墓碑还新。
    put(b, key, JSON.stringify({ id: 'delete-wins', title: '离线修改' }), Date.now() + 60_000);
    rmSync(join(a, key));
    expect((await runnerA.sync()).deleted).toBe(1);

    const pulled = await runnerB.sync();
    expect(pulled.deleted).toBe(1);
    expect(pulled.uploaded).toBe(0);
    expect(pulled.message).toContain('cloud-sync-deleted');
    expect(() => read(b, key)).toThrow();
    expect(
      findFiles(join(b, 'backups', 'cloud-sync-deleted')).some((path) => path.includes('delete-wins')),
    ).toBe(true);

    // 删除之后再来回同步多少次，都不能重新长出一份。
    await runnerB.sync();
    await runnerA.sync();
    expect(() => read(a, key)).toThrow();
    expect(() => read(b, key)).toThrow();
  });

  it('本机旧身份写下的会话不算别的电脑：侧栏不标外来来源，也不再拦本机修改', async () => {
    const retired = '99999999-8888-4777-8666-555555555555';
    const formerHome = makeHome('former');
    put(formerHome, 'sessions/legacy-owned.json', JSON.stringify({ id: 'legacy-owned' }));
    const former = makeRunner(formerHome, retired);
    await former.sync();

    const home = makeHome('self-ids');
    const runner = makeRunner(home, MACHINE_A);
    await runner.sync({ previousMachineIds: [retired] });
    expect(read(home, 'sessions/legacy-owned.json')).toContain('legacy-owned');
    expect(runner.state.documents['sessions/legacy-owned.json']?.sourceMachineId).toBeUndefined();

    // 不认历史身份时同一条记录会被标成外来来源，正好对照。
    const other = makeHome('self-ids-control');
    const control = makeRunner(other, MACHINE_A);
    await control.sync();
    expect(control.state.documents['sessions/legacy-owned.json']?.sourceMachineId).toBe(retired);
  });

  it('两台电脑有同样的内容时，上传撞上的 CAS 冲突仍记下来源机器', async () => {
    const a = makeHome('same-a');
    const b = makeHome('same-b');
    const key = 'sessions/same-bytes.json';
    put(a, key, JSON.stringify({ id: 'same-bytes' }));
    // B 的副本是搬家搬过来的：内容一模一样，但它的同步状态里没有基线。
    put(b, key, JSON.stringify({ id: 'same-bytes' }));
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    expect(runnerB.state.documents[key]?.sourceMachineId).toBe(MACHINE_A);
  });

  it('墓碑之上的「有意恢复」可以推成新版本，恢复意图随后被清掉', async () => {
    const a = makeHome('restore-a');
    const b = makeHome('restore-b');
    const key = 'sessions/restored.json';
    const bytes = JSON.stringify({ id: 'restored', title: '想找回来' });
    put(a, key, bytes);
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    rmSync(join(a, key));
    await runnerA.sync();
    await runnerB.sync();
    expect(() => read(b, key)).toThrow();

    // B 从删除备份里放回来，并明确表达「我要这一份」。
    put(b, key, bytes);
    const restore = { ...runnerB.state, restore: { [key]: true } };
    expect(await runnerB.sync({ state: restore })).toMatchObject({ uploaded: 1, deleted: 0 });
    expect(runnerB.state.restore?.[key]).toBeUndefined();
    expect((await runnerB.client.getDocument(key))?.deleted).not.toBe(true);
    await runnerA.sync();
    expect(read(a, key)).toBe(bytes);
  });

  it('墓碑之后被复制回来的副本不会复活，除非写下恢复意图', async () => {
    const a = makeHome('resurrect-a');
    const b = makeHome('resurrect-b');
    const key = 'sessions/resurrect.json';
    const bytes = JSON.stringify({ id: 'resurrect' });
    put(a, key, bytes);
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    rmSync(join(a, key));
    await runnerA.sync();
    await runnerB.sync();
    expect(runnerB.state.documents[key]?.deleted).toBe(true);

    // 把备份原样放回去（没有恢复意图）：下一轮仍按删除处理，并留一份新备份。
    put(b, key, bytes);
    expect(await runnerB.sync()).toMatchObject({ deleted: 1, uploaded: 0 });
    expect(() => read(b, key)).toThrow();
    const backups = findFiles(join(b, 'backups', 'cloud-sync-deleted')).filter((path) => path.includes('resurrect'));
    // 备份按内容寻址：同一份字节不会重复堆，但内容确实留下来了。
    expect(backups).toHaveLength(1);
    expect(readFileSync(backups[0]!, 'utf8')).toBe(bytes);
    expect((await runnerB.client.getDocument(key))?.deleted).toBe(true);
  });

  it('两边同时改同一份配置时更新的那份赢，落败版本保存在裁决机器', async () => {
    const a = makeHome('a6');
    const b = makeHome('b6');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    put(a, 'config.json', '{"v":"base"}', base);
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();

    // A 先改但时间更早；B 后改、时间更晚。
    put(a, 'config.json', '{"v":"from-a-older"}', base + 1000);
    put(b, 'config.json', '{"v":"from-b-newer"}', base + 5000);
    await runnerA.sync();
    const reportB = await runnerB.sync();
    expect(reportB.conflicts).toBe(1);

    await runnerA.sync();
    expect(read(a, 'config.json')).toBe('{"v":"from-b-newer"}');
    expect(read(b, 'config.json')).toBe('{"v":"from-b-newer"}');

    const conflicts = findFiles(join(b, 'backups', 'cloud-sync-conflicts'));
    expect(conflicts.map((path) => readFileSync(path, 'utf8'))).toContain('{"v":"from-a-older"}');
  });

  it('正在跑的会话不上传，跑完之后才同步', async () => {
    const a = makeHome('a7');
    const b = makeHome('b7');
    put(a, 'sessions/live.json', '{"id":"live","turnState":"running"}');
    const runnerA = makeRunner(a, MACHINE_A);
    const first = await runnerA.sync();
    expect(first.uploaded).toBe(0);
    expect(first.skipped).toBe(1);

    put(a, 'sessions/live.json', '{"id":"live","turnState":"completed"}');
    const second = await runnerA.sync();
    expect(second.uploaded).toBe(1);

    const runnerB = makeRunner(b, MACHINE_B);
    await runnerB.sync();
    expect(read(b, 'sessions/live.json')).toContain('completed');
  });

  it('会话里的机器来源字段原样跨机器传递，不会被目标机器改写', async () => {
    const a = makeHome('a8');
    const b = makeHome('b8');
    put(a, 'sessions/origin.json', JSON.stringify({ id: 'origin', originMachineId: MACHINE_A }));
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    expect(JSON.parse(read(b, 'sessions/origin.json')).originMachineId).toBe(MACHINE_A);
  });

  it('连不上服务端时报告 offline，而不是抛异常或丢状态', async () => {
    const a = makeHome('a9');
    put(a, 'sessions/offline.json', '{"id":"offline"}');
    const runner = makeRunner(a, MACHINE_A);
    const report = await runner.sync({ client: createSyncClient({ serverUrl: 'http://127.0.0.1:1', token: 'x', encryptionKey: deriveSpaceKeys(PASSPHRASE, 'default').encryptionKey }) });
    expect(report.outcome).toBe('offline');
    // 本地文件不动，游标也不前进。
    expect(read(a, 'sessions/offline.json')).toContain('offline');
    expect(runner.state.cursor).toBe(0);
  });

  it('口令不对时被拒绝，且不会写入任何东西', async () => {
    const a = makeHome('a10');
    put(a, 'sessions/nope.json', '{"id":"nope"}');
    const runner = makeRunner(a, MACHINE_A);
    const report = await runner.sync();
    expect(report.outcome).toBe('ok');
    const other = makeHome('other10');
    const otherRunner = makeRunner(other, MACHINE_B, 'incorrect-password');
    put(other, 'sessions/private.json', '{}');
    const denied = await otherRunner.sync();
    expect(denied.outcome).toBe('error');
    expect(denied.uploaded).toBe(0);
    expect(otherRunner.state.cursor).toBe(0);
    expect(readdirSync(join(serverRoot, 'accounts-v3'))).toEqual([deriveSpaceKeys(PASSPHRASE, 'default').accountId]);
    expect(() => read(other, 'sessions/nope.json')).toThrow();
  });

  it('大文件（约 2MB 会话）能完整往返', async () => {
    const a = makeHome('a11');
    const b = makeHome('b11');
    const big = JSON.stringify({
      id: 'big',
      messages: Array.from({ length: 40_000 }, (_, index) => ({ role: 'user', content: `line-${index}` })),
    });
    expect(big.length).toBeGreaterThan(1_000_000);
    put(a, 'sessions/big.json', big);
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    expect((await runnerA.sync()).uploaded).toBe(1);
    expect((await runnerB.sync()).downloaded).toBe(1);
    expect(read(b, 'sessions/big.json')).toBe(big);
    expect(statSync(join(b, 'sessions/big.json')).size).toBe(Buffer.byteLength(big));
  });

  it('会话中的图片引用不会触发二进制资源同步', async () => {
    const a = makeHome('a12');
    const b = makeHome('b12');
    put(
      a,
      'sessions/with-image.json',
      JSON.stringify({ id: 'with-image', snapshot: { text: '![x](images/image-abc.png)' } }),
    );
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    expect(read(b, 'sessions/with-image.json')).toContain('images/image-abc.png');
    expect(() => readFileSync(join(b, 'images/image-abc.png'))).toThrow();
  });

  it('两边都有配置时以最新的那份为准，并回传到另一台', async () => {
    const a = makeHome('a14');
    const b = makeHome('b14');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    put(a, 'config.json', '{"providers":[{"id":"old"}]}', base);
    const runnerA = makeRunner(a, MACHINE_A);
    await runnerA.sync();

    // B 是后写的那台：它的配置更新，按「以最新的为准」应当赢，并回传给 A。
    put(b, 'config.json', '{"providers":[{"id":"newest"}]}', base + 60_000);
    put(b, 'sessions/only-on-b.json', '{"id":"only-on-b"}');
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerB.sync();

    expect(read(b, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
    await runnerA.sync();
    expect(read(a, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
    expect(read(a, 'sessions/only-on-b.json')).toBe('{"id":"only-on-b"}');
  });

  it('服务端那份更新时，本机旧配置会被它覆盖', async () => {
    const a = makeHome('a15');
    const b = makeHome('b15');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    put(a, 'config.json', '{"providers":[{"id":"newest"}]}', base + 60_000);
    const runnerA = makeRunner(a, MACHINE_A);
    await runnerA.sync();

    put(b, 'config.json', '{"providers":[{"id":"stale"}]}', base);
    const runnerB = makeRunner(b, MACHINE_B);
    const report = await runnerB.sync();

    expect(read(b, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
    expect(report.conflicts).toBe(1);
    expect(read(a, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
  });

  it('本机有未上传的修改时，不会被远端旧版本覆盖', async () => {
    const a = makeHome('a13');
    const b = makeHome('b13');
    put(a, 'config.json', '{"v":1}');
    const runnerA = makeRunner(a, MACHINE_A);
    const runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();

    // B 改完还没同步；A 又推了新版。
    put(b, 'config.json', '{"v":"b-local-edit"}');
    put(a, 'config.json', '{"v":"a-newer"}');
    await runnerA.sync();

    const report = await runnerB.sync();
    // 本机这份在 push 阶段就被判定为更新（或冲突），结束时两台机器必须一致。
    expect(report.outcome, report.message).toBe('ok');
    await runnerA.sync();
    expect(read(a, 'config.json')).toBe(read(b, 'config.json'));
  });
});

describe('增量队列与并发', () => {
  it('长时间占用的会话留在检查点，继续下载后续页，解锁前不写网', async () => {
    const a = makeHome('lease-a'),
      b = makeHome('lease-b');
    const live = 'sessions/a-live.json',
      next = 'sessions/b-next.json';
    put(a, live, '{"id":"a-live"}');
    put(a, next, '{"id":"b-next"}');
    put(b, 'config.json', '{}');
    await makeRunner(a, MACHINE_A).sync();
    const runner = makeRunner(b, MACHINE_B);
    const lease = acquireSessionTurnLease('a-live', join(b, 'sessions'))!;
    const push = vi.spyOn(runner.client, 'pushDocument');
    const get = vi.spyOn(runner.client, 'getDocument');
    const saved: SyncState[] = [];
    const checkpoint: SyncDeps['checkpoint'] = (state) => {
      saved.push(structuredClone(state));
    };
    const progress = vi.fn();
    try {
      const client = { ...runner.client, listChanges: (since: number) => runner.client.listChanges(since, 1) };
      expect(await runner.sync({ client, checkpoint, progress })).toMatchObject({
        outcome: 'pending',
        downloaded: 1,
        // 被租约挡住的只有那条会话：本机 config.json 照常发出去（下载与上传是两条流）。
        uploaded: 1,
      });
      expect(saved.at(-1)?.pending?.[live]?.version).toBe(1);
      expect(saved.at(-1)?.cursor).toBe(2);
      expect(read(b, next)).toBe(read(a, next));
      expect(push.mock.calls.map(([body]) => body.key)).toEqual(['config.json']);
      expect(get.mock.calls).toEqual([[next]]);
    } finally {
      lease.release();
    }
    get.mockClear();
    const report = await makeRunner(b, MACHINE_B).sync({
      state: saved.at(-1),
      client: runner.client,
      checkpoint,
      progress,
    });
    expect(report).toMatchObject({ outcome: 'ok', downloaded: 1, uploaded: 0, sessionsChanged: true });
    expect(get.mock.calls).toEqual([[live]]);
    expect(progress.mock.calls.map(([value]) => value)).toContainEqual({ direction: 'push', count: 1 });
  });

  it('分页预算耗尽与损坏的游标都阻断上传', async () => {
    const home = makeHome('pages');
    put(home, 'config.json', '{}');
    const runner = makeRunner(home, MACHINE_A);
    const push = vi.spyOn(runner.client, 'pushDocument');
    const entry = {
      key: 'retired/config',
      cursor: 0,
      kind: 'config' as const,
      hash: '',
      updatedAt: '',
      machineId: '',
      version: 1,
      deleted: true,
    };
    const full = await runner.sync({
      client: {
        ...runner.client,
        listChanges: async (since) => ({
          entries: [{ ...entry, cursor: since + 1 }],
          nextCursor: since + 1,
          hasMore: true,
        }),
      },
    });
    expect(full.outcome).toBe('pending');
    expect(runner.state.cursor).toBe(100);
    for (const page of [
      { entries: [], nextCursor: 100, hasMore: true },
      { entries: [], nextCursor: 102, hasMore: false },
      { entries: [{ ...entry, cursor: 102 }], nextCursor: 102, hasMore: false },
    ]) {
      expect((await runner.sync({ client: { ...runner.client, listChanges: async () => page } })).outcome).toBe(
        'error',
      );
      expect(runner.state.cursor).toBe(100);
    }
    expect(push).not.toHaveBeenCalled();
  });

  it('下载中本机文件变动时保留现场，下轮重核再允许上传', async () => {
    const a = makeHome('moving-a'),
      b = makeHome('moving-b');
    put(a, 'config.json', '{"cloud":true}');
    put(b, 'config.json', '{}');
    put(b, 'model-rules.json', '{}');
    await makeRunner(a, MACHINE_A).sync();
    const runner = makeRunner(b, MACHINE_B);
    const pushed: string[] = [];
    const report = await runner.sync({
      client: {
        ...runner.client,
        async pushDocument(input) {
          pushed.push(input.key);
          return runner.client.pushDocument(input);
        },
        async getDocument(key) {
          const doc = await runner.client.getDocument(key);
          put(b, key, '{"savedDuringFetch":true}');
          return doc;
        },
      },
    });
    // config.json 这一轮被挡下了，但没有理由连带挡住与本轮无关的本机文件。
    expect(report).toMatchObject({ outcome: 'pending', uploaded: 1, downloaded: 0 });
    expect(pushed).toEqual(['model-rules.json']);
    expect(read(b, 'config.json')).toBe('{"savedDuringFetch":true}');
    expect(runner.state.pending?.['config.json']).toBeDefined();
    expect((await runner.sync()).outcome).toBe('ok');
  });

  it('上传 CAS 冲突只持久排队，下一轮先拉，首次碰撞的落败会话可恢复', async () => {
    const a = makeHome('cas-a'),
      b = makeHome('cas-b');
    const key = 'sessions/a.json';
    put(b, key, '{"history":"local"}', 10_000);
    put(b, 'sessions/b.json', '{}');
    put(a, key, '{"history":"cloud"}', 20_000);
    const runner = makeRunner(b, MACHINE_B),
      rival = makeRunner(a, MACHINE_A);
    const get = vi.spyOn(runner.client, 'getDocument');
    const saved = vi.fn();
    const report = await runner.sync({
      checkpoint: saved,
      client: {
        ...runner.client,
        async pushDocument(input) {
          expect(input.key).toBe(key);
          await rival.sync();
          return runner.client.pushDocument(input);
        },
      },
    });
    expect(report).toMatchObject({ outcome: 'pending', uploaded: 0, downloaded: 0 });
    expect(get).not.toHaveBeenCalled();
    expect(saved.mock.lastCall?.[0].pending[key].version).toBe(1);
    expect(read(b, key)).toContain('local');
    expect(await runner.sync()).toMatchObject({ outcome: 'ok', downloaded: 1, conflicts: 1, uploaded: 1 });
    expect(readdirSync(join(b, 'sessions')).filter((name) => name.endsWith('.json'))).toEqual(['a.json', 'b.json']);
    expect(findFiles(join(b, 'backups')).map((path) => readFileSync(path, 'utf8'))).toEqual(['{"history":"local"}']);
    expect(read(b, key)).toContain('cloud');
  });

  it('回执丢失后按元数据确认上传和删除，不再 GET 或发新版本', async () => {
    const home = makeHome('ack');
    const key = 'sessions/ack.json';
    put(home, key, '{}');
    const runner = makeRunner(home, MACHINE_A);
    const get = vi.spyOn(runner.client, 'getDocument');
    expect(
      (
        await runner.sync({
          client: {
            ...runner.client,
            async pushDocument(input) {
              await runner.client.pushDocument(input);
              throw new TypeError('reply lost');
            },
          },
        })
      ).outcome,
    ).toBe('offline');
    expect(await runner.sync()).toMatchObject({ outcome: 'ok', uploaded: 0, downloaded: 0 });
    expect(runner.state.documents[key]?.version).toBe(1);
    rmSync(join(home, key));
    expect(
      (
        await runner.sync({
          client: {
            ...runner.client,
            async deleteDocument(input) {
              await runner.client.deleteDocument(input);
              throw new TypeError('reply lost');
            },
          },
        })
      ).outcome,
    ).toBe('offline');
    expect(await runner.sync()).toMatchObject({ outcome: 'ok', deleted: 0 });
    expect(runner.state.documents[key]).toMatchObject({ version: 2, deleted: true });
    expect(get).not.toHaveBeenCalled();
  });

  it('下载异常保留可重放的待办，拒绝版本回退、坏正文及未确认的消失', async () => {
    const a = makeHome('bad-a'),
      b = makeHome('bad-b');
    put(a, 'config.json', '{"v":1}');
    put(b, 'storage.json', '{}');
    await makeRunner(a, MACHINE_A).sync();
    const runner = makeRunner(b, MACHINE_B);
    for (const transform of [
      (r: NonNullable<Awaited<ReturnType<typeof runner.client.getDocument>>>) => ({ ...r, version: 0 }),
      (r: NonNullable<Awaited<ReturnType<typeof runner.client.getDocument>>>) => ({ ...r, content: 'bad' }),
      () => null,
    ]) {
      expect(
        await runner.sync({
          client: { ...runner.client, getDocument: async (key) => transform((await runner.client.getDocument(key))!) },
        }),
      ).toMatchObject({ outcome: 'error', downloaded: 0 });
      expect(runner.state.pending?.['config.json']?.version).toBe(1);
    }
    // 与本轮无关的本机文件在第一条错误轮里就已经发出去了，不会因为坏正文反复重发。
    expect(runner.state.documents['storage.json']?.version).toBe(1);
    const saved = structuredClone(runner.state);
    expect(await makeRunner(b, MACHINE_B).sync({ state: saved })).toMatchObject({
      outcome: 'ok',
      uploaded: 0,
      downloaded: 1,
    });
  });

  it('同一会话只差创建机器时保留已有可信字段，后续空轮不产生新版本', async () => {
    const a = makeHome('origin-a'),
      b = makeHome('origin-b');
    const legacy = 'sessions/legacy.json',
      marked = 'sessions/marked.json';
    const bare = '{"history":"same"}',
      tagged = JSON.stringify({ history: 'same', originMachineId: MACHINE_A });
    put(a, legacy, bare);
    put(b, legacy, tagged);
    put(a, marked, tagged);
    put(b, marked, bare);
    const runnerA = makeRunner(a, MACHINE_A),
      runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    expect(await runnerB.sync()).toMatchObject({ outcome: 'ok', uploaded: 0, conflicts: 0 });
    expect(read(b, legacy)).toBe(tagged);
    expect(read(b, marked)).toBe(tagged);
    expect(read(a, legacy)).toBe(bare);
    expect((await runnerB.sync()).uploaded).toBe(0);
    put(a, legacy, tagged);
    expect((await runnerA.sync()).uploaded).toBe(0);
    put(b, marked, bare);
    expect(await runnerB.sync()).toMatchObject({ downloaded: 1, uploaded: 0 });
    expect(read(b, marked)).toBe(tagged);
    expect((await runnerB.client.listChanges(0)).entries).toHaveLength(2);
    expect((await runnerB.client.getDocument(legacy))?.content).toBe(Buffer.from(bare).toString('base64'));
  });

  it('云端旧格式继续更新时保留本机已知的创建机器；后续真实编辑才带来源创建新版', async () => {
    const a = makeHome('retained-a'),
      b = makeHome('retained-b');
    const key = 'sessions/history.json';
    put(a, key, '{"step":1}');
    put(b, key, JSON.stringify({ step: 1, originMachineId: MACHINE_A }));
    const runnerA = makeRunner(a, MACHINE_A),
      runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    put(a, key, '{"step":2}');
    await runnerA.sync();
    expect(await runnerB.sync()).toMatchObject({ outcome: 'ok', uploaded: 0, conflicts: 0, downloaded: 1 });
    expect(JSON.parse(read(b, key))).toEqual({ step: 2, originMachineId: MACHINE_A });
    expect((await runnerB.sync()).uploaded).toBe(0);
    put(b, key, '{"step":3}');
    expect(await runnerB.sync()).toMatchObject({ outcome: 'ok', uploaded: 1 });
    const cloud = await runnerB.client.getDocument(key);
    expect(JSON.parse(Buffer.from(cloud!.content!, 'base64').toString())).toEqual({
      step: 3,
      originMachineId: MACHINE_A,
    });
    expect(cloud?.version).toBe(3);
  });

  it('冲突的显式来源不会改写历史或接管归属；下轮复用已核对的冲突', async () => {
    const a = makeHome('dispute-a'),
      b = makeHome('dispute-b');
    const key = 'sessions/review.json';
    const one = JSON.stringify({ originMachineId: MACHINE_A, history: 'a' });
    const two = JSON.stringify({ originMachineId: MACHINE_B, history: 'b' });
    put(a, key, one);
    put(b, key, two);
    await makeRunner(a, MACHINE_A).sync();
    const runner = makeRunner(b, MACHINE_B);
    const get = vi.spyOn(runner.client, 'getDocument');
    expect(await runner.sync()).toMatchObject({ outcome: 'pending', uploaded: 0, downloaded: 0, conflicts: 1 });
    expect(read(b, key)).toBe(two);
    expect(findFiles(join(b, 'backups')).map((path) => readFileSync(path, 'utf8'))).toEqual([one]);
    get.mockClear();
    expect((await runner.sync()).outcome).toBe('pending');
    expect(get).not.toHaveBeenCalled();
    put(b, key, one);
    expect((await runner.sync()).outcome).toBe('ok');
  });

  it('文档内的会话 ID 与 key 不一致时保留本机和检查点', async () => {
    const home = makeHome('wrong-id');
    const key = 'sessions/right.json';
    put(home, key, '{"id":"right"}');
    const runner = makeRunner(home, MACHINE_B),
      wrong = Buffer.from('{"id":"wrong"}');
    await runner.client.pushDocument({
      key,
      kind: 'session',
      machineId: MACHINE_A,
      baseVersion: 0,
      updatedAt: new Date().toISOString(),
      hash: sha256Hex(wrong),
      size: wrong.length,
      content: wrong.toString('base64'),
    });
    expect(await runner.sync()).toMatchObject({ outcome: 'error', uploaded: 0, downloaded: 0 });
    expect(read(home, key)).toBe('{"id":"right"}');
    expect(runner.state.pending?.[key]?.version).toBe(1);
  });

  it('同 key 的日志版本页内和跨页回退均停止；恢复基线可从 cursor 0 重放老版本', async () => {
    const home = makeHome('version-check');
    const key = 'sessions/order.json';
    put(home, key, '{}');
    for (const split of [true, false]) {
      const runner = makeRunner(home, MACHINE_A);
      const first = {
        key,
        kind: 'session' as const,
        machineId: MACHINE_B,
        updatedAt: '2026-01-01',
        hash: sha256Hex(Buffer.from('{}')),
        deleted: false,
        cursor: 1,
        version: 2,
      };
      const bad = { ...first, version: 1, cursor: 2 };
      const client = {
        ...runner.client,
        listChanges: async (since: number) =>
          split && !since
            ? { entries: [first], nextCursor: 1, hasMore: true }
            : { entries: split ? [bad] : [first, bad], nextCursor: 2, hasMore: false },
      };
      expect(await runner.sync({ client })).toMatchObject({ outcome: 'error', uploaded: 0 });
      expect(runner.state.cursor).toBe(split ? 1 : 0);
      const saved = structuredClone(runner.state);
      if (split)
        expect(await makeRunner(home, MACHINE_A).sync({ state: saved, client })).toMatchObject({
          outcome: 'error',
          uploaded: 0,
        });
      const restored = makeRunner(home, MACHINE_A);
      restored.state.documents[key] = { hash: first.hash, version: 2, updatedAt: first.updatedAt, size: 2, mtimeMs: 0 };
      const get = vi.spyOn(restored.client, 'getDocument');
      expect(
        await restored.sync({
          client: {
            ...restored.client,
            listChanges: async () => ({
              entries: [
                { ...first, version: 1 },
                { ...first, cursor: 2 },
              ],
              nextCursor: 2,
              hasMore: false,
            }),
          },
        }),
      ).toMatchObject({ outcome: 'ok', uploaded: 0 });
      expect(get).not.toHaveBeenCalled();
    }
  });

  it('每份 PUT 与 DELETE 回执在下个请求前单独落盘', async () => {
    const home = makeHome('receipts');
    const runner = makeRunner(home, MACHINE_A);
    const keys = ['config.json', 'storage.json'];
    for (const key of keys) put(home, key, '{}');
    const persisted = new Map<string, number>();
    const calls: string[] = [];
    const checkpoint: SyncDeps['checkpoint'] = (state) => {
      for (const [key, base] of Object.entries(state.documents)) persisted.set(key, base.version);
    };
    const client = {
      ...runner.client,
      async pushDocument(input: Parameters<typeof runner.client.pushDocument>[0]) {
        if (calls.length) expect(persisted.get(calls.at(-1)!)).toBe(1);
        calls.push(input.key);
        return runner.client.pushDocument(input);
      },
      async deleteDocument(input: Parameters<typeof runner.client.deleteDocument>[0]) {
        if (calls.length) expect(persisted.get(calls.at(-1)!)).toBe(2);
        calls.push(input.key);
        return runner.client.deleteDocument(input);
      },
    };
    expect((await runner.sync({ client, checkpoint })).uploaded).toBe(2);
    calls.length = 0;
    for (const key of keys) rmSync(join(home, key));
    expect((await runner.sync({ client, checkpoint })).deleted).toBe(2);
  });

  it('旧恢复基线从日志获得显示来源；不会把上传机器写进会话正文', async () => {
    const a = makeHome('restore-a'),
      b = makeHome('restore-b');
    const key = 'sessions/old.json';
    put(a, key, '{}');
    put(b, key, '{}');
    const runnerA = makeRunner(a, MACHINE_A);
    await runnerA.sync();
    const runner = makeRunner(b, MACHINE_B);
    runner.state.documents[key] = {
      hash: sha256Hex(Buffer.from('{}')),
      version: 1,
      size: 2,
      updatedAt: '2026-01-01',
      mtimeMs: 1,
    };
    const get = vi.spyOn(runner.client, 'getDocument');
    const checkpoint = vi.fn();
    expect(await runner.sync({ checkpoint })).toMatchObject({ uploaded: 0, downloaded: 0 });
    expect(get).not.toHaveBeenCalled();
    expect(runner.state.documents[key].sourceMachineId).toBe(MACHINE_A);
    expect(read(b, key)).toBe('{}');
  });

  it('墓碑保留本机插件开关，切换本机开关不会复活共享记录', async () => {
    const a = makeHome('plugins-a'),
      b = makeHome('plugins-b');
    const key = 'plugins-state.json';
    put(a, key, '{"disabled":["todo"]}');
    const runnerA = makeRunner(a, MACHINE_A),
      runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    put(b, key, '{"disabled":["todo","cloud-sync"]}');
    rmSync(join(a, key));
    await runnerA.sync();
    expect(await runnerB.sync()).toMatchObject({ uploaded: 0, deleted: 1 });
    expect(JSON.parse(read(b, key)).disabled).toEqual(['cloud-sync']);
    put(b, key, '{"disabled":["cloud-sync"]}');
    expect((await runnerB.sync()).uploaded).toBe(0);
    expect((await runnerB.client.getDocument(key))?.deleted).toBe(true);
    put(b, key, '{"disabled":["cloud-sync","web-search"]}');
    expect((await runnerB.sync()).uploaded).toBe(1);
    expect((await runnerB.client.getDocument(key))?.version).toBe(3);
  });

  it('目录被换成符号链接后不会推删除，也不会把远端墓碑写到链接目标', async () => {
    const a = makeHome('sym-a'),
      b = makeHome('sym-b'),
      outside = makeHome('sym-out');
    const key = 'sessions/safe.json';
    put(a, key, '{}');
    put(outside, 'safe.json', 'outside');
    const runnerA = makeRunner(a, MACHINE_A),
      runnerB = makeRunner(b, MACHINE_B);
    await runnerA.sync();
    await runnerB.sync();
    rmSync(join(b, 'sessions'), { recursive: true });
    symlinkSync(outside, join(b, 'sessions'));
    expect(await runnerB.sync()).toMatchObject({ uploaded: 0, deleted: 0 });
    expect((await runnerB.client.getDocument(key))?.deleted).toBeFalsy();
    rmSync(join(a, key));
    await runnerA.sync();
    expect(await runnerB.sync()).toMatchObject({ outcome: 'pending', uploaded: 0, deleted: 0 });
    expect(read(outside, 'safe.json')).toBe('outside');
  });

  it('监听覆盖的空轮不枚举或读取文件，原地编辑只检查被改的 key', async () => {
    const home = makeHome('track');
    const key = 'sessions/live.json';
    put(home, key, '{"v":1}');
    put(home, 'images/b.png', 'bytes');
    const runner = makeRunner(home, MACHINE_A);
    const tracker = createDocumentTracker(home);
    const scan = vi.spyOn(documents, 'documentKeys'),
      inspect = vi.spyOn(documents, 'inspectDocument');
    try {
      await runner.sync({ tracker });
      await runner.sync({ tracker });
      scan.mockClear();
      inspect.mockClear();
      expect(await runner.sync({ tracker })).toMatchObject({ outcome: 'ok', downloaded: 0, uploaded: 0 });
      expect(scan).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      put(home, key, '{"v":2}');
      await vi.waitFor(async () => expect((await runner.sync({ tracker })).uploaded).toBe(1));
      expect(new Set(inspect.mock.calls.map(([, k]) => k))).toEqual(new Set([key]));
    } finally {
      scan.mockRestore();
      inspect.mockRestore();
      tracker.close();
    }
  });
});

it('会话 rename 后进程退出，重放时按哈希确认来源且不再下载', async () => {
  const a = makeHome('rename-a'),
    b = makeHome('rename-b');
  const key = 'sessions/restart.json';
  put(a, key, '{"id":"restart"}');
  await makeRunner(a, MACHINE_A).sync();
  const runner = makeRunner(b, MACHINE_B);
  let beforeRename: SyncState | undefined;
  await runner.sync({
    checkpoint: (state) => {
      if (state.pending?.[key]?.receivedFrom) beforeRename = structuredClone(state);
    },
  });
  expect(beforeRename?.pending?.[key]?.receivedFrom).toBe(MACHINE_A);
  const get = vi.spyOn(runner.client, 'getDocument');
  expect(await runner.sync({ state: beforeRename })).toMatchObject({
    outcome: 'ok',
    uploaded: 0,
    downloaded: 0,
    sessionsChanged: true,
  });
  expect(get).not.toHaveBeenCalled();
  expect(runner.state.documents[key]?.sourceMachineId).toBe(MACHINE_A);
});

it('本机删除遇到对端修改，保存删除意图；历史墓碑跨页后已重建时仅合并当前版本', async () => {
  const a = makeHome('recreate-a'),
    b = makeHome('recreate-b');
  const key = 'sessions/reborn.json';
  const runnerA = makeRunner(a, MACHINE_A),
    runnerB = makeRunner(b, MACHINE_B);
  put(a, key, '{"value":"first"}');
  await runnerA.sync();
  await runnerB.sync();
  rmSync(join(b, key));
  rmSync(join(a, key));
  await runnerA.sync();
  put(a, key, '{"value":"latest"}');
  await runnerA.sync();
  const get = vi.spyOn(runnerB.client, 'getDocument');
  expect(
    await runnerB.sync({ client: { ...runnerB.client, listChanges: (since) => runnerB.client.listChanges(since, 1) } }),
  ).toMatchObject({ outcome: 'ok', conflicts: 1, downloaded: 1, uploaded: 0, deleted: 0 });
  expect(get.mock.calls).toEqual([[key]]);
  expect(runnerB.state.documents[key]?.version).toBe(3);
  expect(read(b, key)).toBe(read(a, key));
  expect(findFiles(join(b, 'backups')).some((path) => path.endsWith('v3.deleted'))).toBe(true);
});

it('删除 CAS 无当前记录时持久复核，服务端缺记录不能触发强制重建或第二次删除', async () => {
  const home = makeHome('unconfirmed');
  const key = 'config.json';
  put(home, key, '{}');
  const runner = makeRunner(home, MACHINE_A);
  await runner.sync();
  rmSync(join(home, key));
  const deleted = vi.fn(async () => ({ ok: false, conflict: true, current: null }) as const);
  const client = { ...runner.client, deleteDocument: deleted, getDocument: vi.fn(async () => null) };
  expect(await runner.sync({ client })).toMatchObject({ outcome: 'pending', deleted: 0 });
  expect(runner.state.pending?.[key]?.checkMissing).toBe(true);
  expect(await runner.sync({ client })).toMatchObject({ outcome: 'error', uploaded: 0, deleted: 0 });
  expect(deleted).toHaveBeenCalledTimes(1);
  expect(client.getDocument).toHaveBeenCalledTimes(1);
});

it('超限的远端版本保留待办，后续轮不重复取正文，提高上限后续拉', async () => {
  const a = makeHome('limit-a'),
    b = makeHome('limit-b');
  const key = 'sessions/large.json';
  put(a, key, `{"value":"${'x'.repeat(116)}"}`);
  put(a, 'sessions/small.json', '{}');
  put(b, 'config.json', '{}');
  await makeRunner(a, MACHINE_A).sync();
  const runner = makeRunner(b, MACHINE_B);
  const get = vi.spyOn(runner.client, 'getDocument');
  // 超限的那份留在待办里，但本机 config.json 不等它，照样先发出去。
  expect(await runner.sync({ maxDocumentBytes: 64 })).toMatchObject({ outcome: 'pending', uploaded: 1, downloaded: 1 });
  expect(runner.state.pending?.[key]?.requiredBytes).toBe(128);
  get.mockClear();
  expect((await runner.sync({ maxDocumentBytes: 64 })).outcome).toBe('pending');
  expect(get).not.toHaveBeenCalled();
  expect(await runner.sync()).toMatchObject({ outcome: 'ok', uploaded: 0, downloaded: 1 });
});

it('等正文时另一个进程取得会话租约，不会覆盖它刚打开的文件', async () => {
  const a = makeHome('start-a'),
    b = makeHome('start-b');
  const key = 'sessions/start.json';
  put(a, key, '{"remote":true}');
  put(b, key, '{"local":true}', 1_000);
  await makeRunner(a, MACHINE_A).sync();
  const runner = makeRunner(b, MACHINE_B);
  let lease: ReturnType<typeof acquireSessionTurnLease> = null;
  try {
    const report = await runner.sync({
      client: {
        ...runner.client,
        async getDocument(k) {
          const value = await runner.client.getDocument(k);
          lease = acquireSessionTurnLease('start', join(b, 'sessions'));
          return value;
        },
      },
    });
    expect(report).toMatchObject({ outcome: 'pending', uploaded: 0, downloaded: 0 });
    expect(read(b, key)).toBe('{"local":true}');
  } finally {
    (lease as ReturnType<typeof acquireSessionTurnLease>)?.release();
  }
  expect((await runner.sync()).downloaded).toBe(1);
});

function findFiles(root: string, out: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) findFiles(path, out);
    else out.push(path);
  }
  return out;
}

/**
 * 下载与上传是两条流：首次同步要拉几十上百份会话，本机的新会话与配置不该排在
 * 那后面。这里把下载停在第一份远端文档上，再看本机的会话有没有先发出去。
 */
it('云端正在下载时，本机的会话已经上传', async () => {
  const remote = makeHome('parallel-a');
  for (const id of ['a1', 'a2', 'a3']) {
    put(remote, `sessions/${id}.json`, JSON.stringify({ id, turnState: 'completed', originMachineId: MACHINE_A }));
  }
  expect((await makeRunner(remote, MACHINE_A).sync()).outcome).toBe('ok');

  const local = makeHome('parallel-b');
  put(local, 'sessions/local.json', JSON.stringify({ id: 'local', turnState: 'completed', originMachineId: MACHINE_B }));
  const runner = makeRunner(local, MACHINE_B);
  let release = () => {};
  const downloadGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let parked = () => {};
  const firstDownload = new Promise<void>((resolve) => {
    parked = resolve;
  });
  let downloads = 0;
  let uploaded = () => {};
  const firstUpload = new Promise<string>((resolve) => {
    uploaded = () => resolve('uploaded');
  });
  const running = runner.sync({
    client: {
      ...runner.client,
      async getDocument(key) {
        if (downloads++ === 0) {
          parked();
          await downloadGate;
        }
        return runner.client.getDocument(key);
      },
      async pushDocument(input) {
        if (input.key === 'sessions/local.json') uploaded();
        return runner.client.pushDocument(input);
      },
    },
  });
  await firstDownload;
  // 旧实现要等下载全部跑完才轮到上传，这里就会超时。
  const timeout = new Promise<string>((resolve) => {
    setTimeout(() => resolve('timeout'), 2_000).unref?.();
  });
  expect(await Promise.race([firstUpload, timeout])).toBe('uploaded');
  release();
  expect(await running).toMatchObject({ outcome: 'ok', downloaded: 3 });
  expect(read(local, 'sessions/local.json')).toContain('"local"');
});

describe('同步优先级', () => {
  it('首次拉取时优先下载用户正在看的会话', async () => {
    const source = makeHome('pull-priority-a');
    const target = makeHome('pull-priority-b');
    for (const id of ['s1', 's2', 's3'])
      put(source, `sessions/${id}.json`, JSON.stringify({ id, turnState: 'completed' }), 1_000_000);
    const a = makeRunner(source, MACHINE_A);
    const b = makeRunner(target, MACHINE_B);
    expect(await a.sync()).toMatchObject({ outcome: 'ok', uploaded: 3 });

    const order: string[] = [];
    const get = b.client.getDocument.bind(b.client);
    b.client.getDocument = async (key) => {
      order.push(key);
      return get(key);
    };
    expect(await b.sync({ priority: () => ['sessions/s3.json'] })).toMatchObject({
      outcome: 'ok',
      downloaded: 3,
    });
    expect(order).toHaveLength(3);
    expect(order[0]).toBe('sessions/s3.json');
  });

  it('用户正在看的会话先上传，其余仍按原来的顺序', async () => {
    const home = makeHome('priority');
    put(home, 'sessions/cold.json', JSON.stringify({ id: 'cold', turnState: 'completed' }), 1_000_000);
    put(home, 'sessions/warm.json', JSON.stringify({ id: 'warm', turnState: 'completed' }), 2_000_000);
    put(home, 'sessions/hot.json', JSON.stringify({ id: 'hot', turnState: 'completed' }), 3_000_000);
    const runner = makeRunner(home, MACHINE_A);
    const order: string[] = [];
    const push = runner.client.pushDocument.bind(runner.client);
    runner.client.pushDocument = async (input) => {
      order.push(input.key);
      return push(input);
    };

    expect(await runner.sync({ priority: () => ['sessions/cold.json'] })).toMatchObject({
      outcome: 'ok',
      uploaded: 3,
    });
    expect(order).toHaveLength(3);
    expect(order[0]).toBe('sessions/cold.json');
    expect(order.slice(1).sort()).toEqual(['sessions/hot.json', 'sessions/warm.json']);
  });

  it('优先级回调抛错或给出未知键时不影响同步', async () => {
    const home = makeHome('priority-broken');
    put(home, 'sessions/one.json', JSON.stringify({ id: 'one', turnState: 'completed' }), 1_000_000);
    const runner = makeRunner(home, MACHINE_A);
    expect(await runner.sync({ priority: () => { throw new Error('boom'); } })).toMatchObject({
      outcome: 'ok',
      uploaded: 1,
    });
    expect(await runner.sync({ priority: () => ['sessions/gone.json'] })).toMatchObject({ outcome: 'ok' });
  });
});
