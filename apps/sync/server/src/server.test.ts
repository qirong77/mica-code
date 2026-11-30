import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLegacySyncClient as createSyncClient } from '@packages/mica-sync/client.js';
import { deriveSpaceKeys, sha256Hex } from '@packages/mica-sync/crypto.js';
import { createSyncServer } from './server.js';

/**
 * 服务端验证账号隔离、CAS 冲突、正文完整性与传输上限。
 * 这些都是「客户端守规矩时看不出来、但一旦出问题就是丢数据」的地方。
 */
const first = deriveSpaceKeys('first-test-password', 'default');
const second = deriveSpaceKeys('second-test-password', 'default');
const unauthorized = deriveSpaceKeys('unapproved-password', 'default');
let root: string;
let server: ReturnType<typeof createSyncServer>['server'];
let base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mica-sync-srv-'));
  writeFileSync(join(root, 'authorized-accounts'), `${first.accountId}\n${second.accountId}\n`);
  // 把请求体上限压到 1MB：413 这条路径要能用小一点的假数据跑到。
  ({ server } = createSyncServer({ legacyV2: true, dataDirectory: root, maxBodyBytes: 1024 * 1024 }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

function document(overrides: Record<string, unknown> = {}) {
  const bytes = Buffer.from(JSON.stringify({ session: overrides.text ?? 'first' }) + '\n');
  return {
    key: 'sessions/a.json',
    kind: 'session',
    hash: sha256Hex(bytes),
    size: bytes.length,
    updatedAt: '2026-01-01T00:00:00.000Z',
    machineId: '11111111-2222-4333-8444-555555555555',
    baseVersion: 0,
    content: bytes.toString('base64'),
    ...overrides,
  };
}

async function call(token: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-mica-sync-token': token, ...init.headers },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('同步服务端', () => {
  it('健康检查不需要令牌', async () => {
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, auth: 'password', service: 'combined' });
  });

  it('没有令牌一律拒绝', async () => {
    const response = await fetch(`${base}/v1/status`);
    expect(response.status).toBe(401);
  });

  it('缺失、空白或部分损坏的授权文件阻止服务启动，已有账号目录也不能代替授权', () => {
    const directory = join(root, 'legacy');
    mkdirSync(join(directory, 'accounts', first.accountId), { recursive: true });
    const start = () => createSyncServer({ legacyV2: true, dataDirectory: directory });
    expect(start).toThrow(/authorized-accounts/);
    for (const content of ['', '  \n', `${first.accountId}\ninvalid\n`]) {
      writeFileSync(join(directory, 'authorized-accounts'), content);
      expect(start).toThrow(/authorized-accounts/);
    }
  });

  it('未授权密码、账号校验值与缺失令牌均无法读写、上传或登记机器', async () => {
    for (const token of [unauthorized.token, first.accountId, 'first-test-password', '']) {
      for (const [method, path] of [
        ['GET', '/v1/status'],
        ['GET', '/v2/documents?key=config.json'],
        ['PUT', '/v2/documents'],
        ['POST', '/v2/uploads'],
        ['POST', '/v2/handshake'],
        ['POST', '/v1/remote/devices'],
        ['DELETE', '/v1/remote/devices/one'],
      ] as const) {
        const result = await call(token, path, { method });
        expect(result.status).toBe(401);
      }
    }
    expect(readdirSync(root)).toEqual(['authorized-accounts']);
    mkdirSync(join(root, 'accounts', unauthorized.accountId), { recursive: true });
    expect((await call(unauthorized.token, '/v1/status')).status).toBe(401);
    expect(readdirSync(join(root, 'accounts', unauthorized.accountId))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('设密命令只保存校验值，拒绝短密码和覆盖已有授权', () => {
    const directory = join(root, 'new-install');
    const script = fileURLToPath(new URL('../../scripts/set-password.sh', import.meta.url));
    const setup = (input: string) =>
      spawnSync(script, [], { input, encoding: 'utf8', env: { ...process.env, MICA_SYNC_DATA: directory } });
    expect(setup('short\n').status).toBe(1);
    expect(existsSync(directory)).toBe(false);
    const passphrase = 'first-test-password';
    const configured = setup(`${passphrase}\n`);
    expect(configured.status, configured.stderr).toBe(0);
    const output = configured.stdout + configured.stderr;
    for (const secret of [passphrase, first.encryptionKey.toString('hex'), first.token]) {
      expect(output).not.toContain(secret);
    }
    const file = join(directory, 'authorized-accounts');
    expect(readdirSync(directory)).toEqual(['authorized-accounts']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(setup('replacement-password').status).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(`${first.accountId}\n`);
  });

  it('不同令牌互相看不见对方的文档', async () => {
    await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document()) });
    const a = await call(first.token, '/v2/documents?key=sessions%2Fa.json');
    const b = await call(second.token, '/v2/documents?key=sessions%2Fa.json');
    expect(a.body.document).toMatchObject({ content: document().content });
    const dir = join(root, 'accounts', first.accountId, 'content', sha256Hex('sessions/a.json').slice(0, 32));
    expect(readFileSync(join(dir, document().hash))).toEqual(Buffer.from(document().content, 'base64'));
    expect(b.body.document).toBeNull();
    const changesB = await call(second.token, '/v2/changes?since=0');
    expect(changesB.body.entries).toEqual([]);
  });

  it('版本连续递增，游标是账号级而不是文档级', async () => {
    const firstWrite = await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document()) });
    expect(firstWrite.body.version).toBe(1);
    const secondWrite = await call(first.token, '/v2/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ text: 'second', baseVersion: 1 })),
    });
    expect(secondWrite.body.version).toBe(2);
    // 换一份文档，版本重新从 1 开始，但游标必须继续往后走。
    await call(first.token, '/v2/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ key: 'sessions/b.json', text: 'third' })),
    });
    const changes = await call(first.token, '/v2/changes?since=0');
    const cursors = (changes.body.entries as { cursor: number }[]).map((entry) => entry.cursor);
    expect(cursors).toEqual([1, 2, 3]);
  });

  it('基线版本对不上就回 409，并且不写任何东西', async () => {
    await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document()) });
    const conflict = await call(first.token, '/v2/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ text: 'other', baseVersion: 0 })),
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body.current as { hash: string }).hash).toBe(document().hash);
    const current = await call(first.token, '/v2/documents?key=sessions%2Fa.json');
    expect((current.body.document as { hash: string }).hash).toBe(document().hash);
  });

  it('rejects legacy file routes, force, sealed payloads, incorrect hashes and sizes before publication', async () => {
    for (const [method, path] of [
      ['GET', '/v1/documents?key=a'],
      ['PUT', '/v1/documents'],
      ['POST', '/v1/handshake'],
      ['GET', '/v1/changes'],
      ['PUT', '/v1/uploads/123/parts'],
      ['POST', '/v1/uploads'],
    ]) {
      expect((await call(first.token, path!, { method })).status).toBe(426);
    }
    for (const override of [
      { force: true },
      { sealed: {} },
      { hash: 'a'.repeat(64) },
      { size: 1 },
      { content: '%'.repeat(24) },
      { baseVersion: undefined },
    ]) {
      expect(
        (await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document(override)) })).status,
      ).toBe(400);
    }
    expect((await call(first.token, '/v2/status')).body.cursor).toBe(0);
  });

  it('普通编辑不会制造冲突副本', async () => {
    await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document()) });
    await call(first.token, '/v2/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ text: 'second', baseVersion: 1 })),
    });
    const accounts = join(root, 'accounts');
    const [account] = readdirSync(accounts);
    expect(existsSync(join(accounts, account!, 'conflicts'))).toBe(false);
  });

  it('删除留下墓碑，变更列表里能看到', async () => {
    await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(document()) });
    await call(first.token, '/v2/documents', {
      method: 'DELETE',
      body: JSON.stringify(document({ baseVersion: 1, content: undefined, hash: '', size: 0 })),
    });
    const changes = await call(first.token, '/v2/changes?since=1');
    const entries = changes.body.entries as { deleted: boolean }[];
    expect(entries.at(-1)?.deleted).toBe(true);
  });

  it('拒绝穿越路径与不合法的 kind', async () => {
    for (const body of [document({ key: '../../etc/passwd' }), document({ kind: 'exe' })]) {
      const result = await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(body) });
      expect(result.status).toBe(400);
    }
  });

  it('请求体超限被拒绝', async () => {
    const huge = document({ content: 'x'.repeat(4 * 1024 * 1024) });
    const result = await call(first.token, '/v2/documents', { method: 'PUT', body: JSON.stringify(huge) });
    expect(result.status).toBe(413);
  });

  it('机器注册后能在状态里看到', async () => {
    await call(first.token, '/v2/handshake', {
      method: 'POST',
      body: JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', name: 'MacBook A', platform: 'darwin-arm64' }),
    });
    const status = await call(first.token, '/v1/status');
    expect(status.body.machines).toBe(1);
  });

  it('同一台电脑换过 id 后，旧记录被认领而不是继续算一台机器', async () => {
    const oldId = '99999999-8888-4777-8666-555555555555';
    const newId = '11111111-2222-4333-8444-555555555555';
    await call(first.token, '/v2/handshake', {
      method: 'POST',
      body: JSON.stringify({ id: oldId, name: 'MacBook A', platform: 'darwin-arm64' }),
    });
    expect((await call(first.token, '/v1/status')).body.machines).toBe(1);
    await call(first.token, '/v2/handshake', {
      method: 'POST',
      body: JSON.stringify({ id: newId, name: 'MacBook A', platform: 'darwin-arm64', previousIds: [oldId] }),
    });
    const status = await call(first.token, '/v1/status');
    expect(status.body.machines).toBe(1);
  });
});

it('resumes after restart with only the missing binary parts and replays the durable receipt', async () => {
  const bytes = Buffer.from([1, 2, 0, 3, 4, 255, 6, 7, 8, 9, 10]);
  const upload = {
    ...document(),
    kind: 'asset' as const,
    key: 'assets/bytes.bin',
    hash: sha256Hex(bytes),
    size: bytes.length,
    content: bytes.toString('base64'),
  };
  const stop = new AbortController();
  const partIndices: number[] = [];
  const visit = async (url: string, init?: RequestInit) => {
    const response = await fetch(url, init);
    if (url.includes('/parts?')) partIndices.push(Number(new URL(url).searchParams.get('index')));
    return response;
  };
  const interrupted = createSyncClient({
    serverUrl: base,
    token: first.token,
    signal: stop.signal,
    fetchImpl: async (url, init) => {
      const response = await visit(url, init);
      if (url.includes('/parts?')) stop.abort();
      return response;
    },
  });
  await expect(interrupted.pushDocumentChunked(upload, 4)).rejects.toThrow();
  expect(partIndices).toEqual([0]);
  expect((await call(first.token, '/v2/status')).body.cursor).toBe(0);
  async function restart() {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ({ server } = createSyncServer({ legacyV2: true, dataDirectory: root }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return createSyncClient({ serverUrl: `http://127.0.0.1:${address.port}`, token: first.token, fetchImpl: visit });
  }
  const receipt = { ok: true, hash: upload.hash, version: 1 };
  const resumed = await restart();
  expect(await resumed.pushDocumentChunked(upload, 4)).toEqual(receipt);
  const client = await restart();
  expect(await client.pushDocumentChunked(upload, 4)).toEqual(receipt);
  expect(partIndices).toEqual([0, 1, 2]);
  expect(await client.getDocument(upload.key)).toMatchObject({ content: upload.content });
  expect((await client.status()).cursor).toBe(1);
});
