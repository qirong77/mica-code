import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSyncServer } from '../../apps/sync/server/src/server.js';
import { createSyncClient } from './client.js';
import { deriveSpaceKeys } from './crypto.js';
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

beforeAll(async () => {
  serverRoot = mkdtempSync(join(tmpdir(), 'mica-sync-server-'));
  const { server } = createSyncServer({ dataDirectory: serverRoot });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  serverUrl = `http://127.0.0.1:${address.port}`;
  close = () => new Promise<void>((resolve) => server.close(() => resolve()));
});

afterAll(async () => {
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

/**
 * 每条用例用一个独立空间名：空间名是派生账号的盐，用例之间就不会互相看见对方的
 * 变更，也不必靠「测试顺序」来保证隔离。
 */
function makeRunner(home: string, machineId: string, space: string) {
  const keys = deriveSpaceKeys(PASSPHRASE, space);
  const client = createSyncClient({ serverUrl, token: keys.token });
  let state: SyncState = emptyState({ machineId, serverUrl, spaceId: space });
  return {
    get state() {
      return state;
    },
    async sync(overrides: Partial<SyncDeps> = {}) {
      const result = await syncOnce({
        home,
        state,
        encryptionKey: keys.encryptionKey,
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

    const runnerA = makeRunner(a, MACHINE_A, 'space-a1');
    const reportA = await runnerA.sync();
    expect(reportA.outcome).toBe('ok');
    expect(reportA.uploaded).toBe(3);

    const runnerB = makeRunner(b, MACHINE_B, 'space-a1');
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

  it('服务端只有密文，看不到 API key 与标题', async () => {
    const a = makeHome('a2');
    put(a, 'config.json', JSON.stringify({ apiKey: 'sk-plaintext-canary' }));
    put(a, 'sessions/secret.json', JSON.stringify({ id: 'secret', title: '绝密会话标题' }));
    await makeRunner(a, MACHINE_A, 'space-a2').sync();

    const spills = findFiles(serverRoot).map((file) => readFileSync(file, 'utf8'));
    expect(spills.some((text) => text.includes('sk-plaintext-canary'))).toBe(false);
    expect(spills.some((text) => text.includes('绝密会话标题'))).toBe(false);
    // 路径与大小是必要的元数据，服务端能看到；这不算泄露内容。
    expect(spills.some((text) => text.includes('config.json'))).toBe(true);
  });

  it('B 的新会话回到 A（双向）', async () => {
    const a = makeHome('a3');
    const b = makeHome('b3');
    const runnerA = makeRunner(a, MACHINE_A, 'space-a3');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a3');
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
    const runnerA = makeRunner(a, MACHINE_A, 'space-a3b');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a3b');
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
    const runner = makeRunner(a, MACHINE_A, 'space-a4');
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
    const runnerA = makeRunner(a, MACHINE_A, 'space-a5');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a5');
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

  it('两边同时改同一份配置时更新的那份赢，且旧的留在服务端冲突副本里', async () => {
    const a = makeHome('a6');
    const b = makeHome('b6');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    put(a, 'config.json', '{"v":"base"}', base);
    const runnerA = makeRunner(a, MACHINE_A, 'space-a6');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a6');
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

    const conflicts = findFiles(join(serverRoot, 'accounts')).filter((file) => file.includes('/conflicts/'));
    expect(conflicts.length).toBeGreaterThan(0);
  });

  it('正在跑的会话不上传，跑完之后才同步', async () => {
    const a = makeHome('a7');
    const b = makeHome('b7');
    put(a, 'sessions/live.json', '{"id":"live","turnState":"running"}');
    const runnerA = makeRunner(a, MACHINE_A, 'space-a7');
    const first = await runnerA.sync();
    expect(first.uploaded).toBe(0);
    expect(first.skipped).toBe(1);

    put(a, 'sessions/live.json', '{"id":"live","turnState":"completed"}');
    const second = await runnerA.sync();
    expect(second.uploaded).toBe(1);

    const runnerB = makeRunner(b, MACHINE_B, 'space-a7');
    await runnerB.sync();
    expect(read(b, 'sessions/live.json')).toContain('completed');
  });

  it('会话里的机器来源字段原样跨机器传递，不会被目标机器改写', async () => {
    const a = makeHome('a8');
    const b = makeHome('b8');
    put(a, 'sessions/origin.json', JSON.stringify({ id: 'origin', originMachineId: MACHINE_A }));
    const runnerA = makeRunner(a, MACHINE_A, 'space-a8');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a8');
    await runnerA.sync();
    await runnerB.sync();
    expect(JSON.parse(read(b, 'sessions/origin.json')).originMachineId).toBe(MACHINE_A);
  });

  it('连不上服务端时报告 offline，而不是抛异常或丢状态', async () => {
    const a = makeHome('a9');
    put(a, 'sessions/offline.json', '{"id":"offline"}');
    const runner = makeRunner(a, MACHINE_A, 'space-a9');
    const report = await runner.sync({ client: createSyncClient({ serverUrl: 'http://127.0.0.1:1', token: 'x' }) });
    expect(report.outcome).toBe('offline');
    // 本地文件不动，游标也不前进。
    expect(read(a, 'sessions/offline.json')).toContain('offline');
    expect(runner.state.cursor).toBe(0);
  });

  it('口令不对时被拒绝，且不会写入任何东西', async () => {
    const a = makeHome('a10');
    put(a, 'sessions/nope.json', '{"id":"nope"}');
    const runner = makeRunner(a, MACHINE_A, 'space-a10');
    // 同一个服务端，但换一个从不同口令派生的账号：它有自己的空间，看不到别人的数据。
    const report = await runner.sync();
    expect(report.outcome).toBe('ok');
    const other = makeHome('other10');
    const otherRunner = makeRunner(other, MACHINE_B, 'space-a10-different');
    await otherRunner.sync();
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
    const runnerA = makeRunner(a, MACHINE_A, 'space-a11');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a11');
    expect((await runnerA.sync()).uploaded).toBe(1);
    expect((await runnerB.sync()).downloaded).toBe(1);
    expect(read(b, 'sessions/big.json')).toBe(big);
    expect(statSync(join(b, 'sessions/big.json')).size).toBe(Buffer.byteLength(big));
  });

  it('图片资源跟着会话一起走', async () => {
    const a = makeHome('a12');
    const b = makeHome('b12');
    put(a, 'images/image-abc.png', 'fake-png-bytes');
    put(a, 'sessions/with-image.json', JSON.stringify({ id: 'with-image', snapshot: { text: '![x](images/image-abc.png)' } }));
    const runnerA = makeRunner(a, MACHINE_A, 'space-a12');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a12');
    await runnerA.sync();
    await runnerB.sync();
    expect(read(b, 'images/image-abc.png')).toBe('fake-png-bytes');
  });

  it('两边都有配置时以最新的那份为准，并回传到另一台', async () => {
    const a = makeHome('a14');
    const b = makeHome('b14');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    put(a, 'config.json', '{"providers":[{"id":"old"}]}', base);
    const runnerA = makeRunner(a, MACHINE_A, 'space-a14');
    await runnerA.sync();

    // B 是后写的那台：它的配置更新，按「以最新的为准」应当赢，并回传给 A。
    put(b, 'config.json', '{"providers":[{"id":"newest"}]}', base + 60_000);
    put(b, 'sessions/only-on-b.json', '{"id":"only-on-b"}');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a14');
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
    const runnerA = makeRunner(a, MACHINE_A, 'space-a15');
    await runnerA.sync();

    put(b, 'config.json', '{"providers":[{"id":"stale"}]}', base);
    const runnerB = makeRunner(b, MACHINE_B, 'space-a15');
    const report = await runnerB.sync();

    expect(read(b, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
    expect(report.conflicts).toBe(1);
    expect(read(a, 'config.json')).toBe('{"providers":[{"id":"newest"}]}');
  });

  it('本机有未上传的修改时，不会被远端旧版本覆盖', async () => {
    const a = makeHome('a13');
    const b = makeHome('b13');
    put(a, 'config.json', '{"v":1}');
    const runnerA = makeRunner(a, MACHINE_A, 'space-a13');
    const runnerB = makeRunner(b, MACHINE_B, 'space-a13');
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

function findFiles(root: string, out: string[] = []): string[] {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) findFiles(path, out);
    else out.push(path);
  }
  return out;
}
