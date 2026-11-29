import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer } from './server.js';

/**
 * 服务端的边界：不同令牌之间必须完全隔离，冲突必须留副本，超限必须拒绝。
 * 这些都是「客户端守规矩时看不出来、但一旦出问题就是丢数据」的地方。
 */
let root: string;
let server: ReturnType<typeof createSyncServer>['server'];
let base: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mica-sync-srv-'));
  // 把请求体上限压到 1MB：413 这条路径要能用小一点的假数据跑到。
  ({ server } = createSyncServer({ dataDirectory: root, maxBodyBytes: 1024 * 1024 }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

const sealed = { algorithm: 'aes-256-gcm' as const, iv: 'aXY=', tag: 'dGFn', ciphertext: 'Y2lwaGVy' };

function document(overrides: Record<string, unknown> = {}) {
  return {
    key: 'sessions/a.json',
    kind: 'session',
    hash: 'h1',
    size: 10,
    updatedAt: '2026-01-01T00:00:00.000Z',
    machineId: '11111111-2222-4333-8444-555555555555',
    baseVersion: 0,
    sealed,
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
  });

  it('没有令牌一律拒绝', async () => {
    const response = await fetch(`${base}/v1/status`);
    expect(response.status).toBe(401);
  });

  it('不同令牌互相看不见对方的文档', async () => {
    await call('token-a', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    const a = await call('token-a', '/v1/documents?key=sessions%2Fa.json');
    const b = await call('token-b', '/v1/documents?key=sessions%2Fa.json');
    expect(a.body.document).not.toBeNull();
    expect(b.body.document).toBeNull();
    const changesB = await call('token-b', '/v1/changes?since=0');
    expect(changesB.body.entries).toEqual([]);
  });

  it('版本连续递增，游标是账号级而不是文档级', async () => {
    const first = await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    expect(first.body.version).toBe(1);
    const second = await call('t', '/v1/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ hash: 'h2', baseVersion: 1 })),
    });
    expect(second.body.version).toBe(2);
    // 换一份文档，版本重新从 1 开始，但游标必须继续往后走。
    await call('t', '/v1/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ key: 'sessions/b.json', hash: 'h3' })),
    });
    const changes = await call('t', '/v1/changes?since=0');
    const cursors = (changes.body.entries as { cursor: number }[]).map((entry) => entry.cursor);
    expect(cursors).toEqual([1, 2, 3]);
  });

  it('基线版本对不上就回 409，并且不写任何东西', async () => {
    await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    const conflict = await call('t', '/v1/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ hash: 'other', baseVersion: 0 })),
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body.current as { hash: string }).hash).toBe('h1');
    const current = await call('t', '/v1/documents?key=sessions%2Fa.json');
    expect((current.body.document as { hash: string }).hash).toBe('h1');
  });

  it('客户端确认覆盖时把被覆盖的那一份留成冲突副本', async () => {
    await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    const forced = await call('t', '/v1/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ hash: 'h2', baseVersion: 1, force: true })),
    });
    expect(forced.status).toBe(200);
    const { readdirSync } = await import('node:fs');
    const accounts = join(root, 'accounts');
    const [account] = readdirSync(accounts);
    expect(readdirSync(join(accounts, account!, 'conflicts')).length).toBe(1);
  });

  it('普通编辑不会制造冲突副本', async () => {
    await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    await call('t', '/v1/documents', {
      method: 'PUT',
      body: JSON.stringify(document({ hash: 'h2', baseVersion: 1 })),
    });
    const { readdirSync, existsSync } = await import('node:fs');
    const accounts = join(root, 'accounts');
    const [account] = readdirSync(accounts);
    expect(existsSync(join(accounts, account!, 'conflicts'))).toBe(false);
  });

  it('删除留下墓碑，变更列表里能看到', async () => {
    await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(document()) });
    await call('t', '/v1/documents', { method: 'DELETE', body: JSON.stringify(document({ baseVersion: 1 })) });
    const changes = await call('t', '/v1/changes?since=1');
    const entries = changes.body.entries as { deleted: boolean }[];
    expect(entries.at(-1)?.deleted).toBe(true);
  });

  it('拒绝穿越路径与不合法的 kind', async () => {
    for (const body of [document({ key: '../../etc/passwd' }), document({ kind: 'exe' })]) {
      const result = await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(body) });
      expect(result.status).toBe(400);
    }
  });

  it('请求体超限被拒绝', async () => {
    const huge = document({ sealed: { ...sealed, ciphertext: 'x'.repeat(4 * 1024 * 1024) } });
    const result = await call('t', '/v1/documents', { method: 'PUT', body: JSON.stringify(huge) });
    expect(result.status).toBe(413);
  });

  it('机器注册后能在状态里看到', async () => {
    await call('t', '/v1/handshake', {
      method: 'POST',
      body: JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', name: 'MacBook A', platform: 'darwin-arm64' }),
    });
    const status = await call('t', '/v1/status');
    expect(status.body.machines).toBe(1);
  });
});
