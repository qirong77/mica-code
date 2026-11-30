import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deriveSpaceKeys, sha256Hex } from '@packages/mica-sync/crypto.js';
import { createSyncServer, parseSyncService, type SyncService } from './server.js';

const allowed = deriveSpaceKeys('service-mode-test', 'default');
const wrong = deriveSpaceKeys('other-service-password', 'default');
let root: string;
let authFile: string;
const servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mica-sync-modes-'));
  authFile = join(root, 'shared-accounts');
  writeFileSync(authFile, `${allowed.accountId}\n`, { mode: 0o600 });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

async function listen(service: SyncService) {
  const { server } = createSyncServer({ legacyV2: true, service, dataDirectory: join(root, service), authFile });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing test port');
  return (path: string, method = 'GET', body?: unknown, token: string | null = allowed.token) =>
    fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers:
        token === null
          ? {}
          : {
              'x-mica-sync-token': token,
              ...(typeof body === 'string' ? { 'content-type': 'application/octet-stream' } : {}),
            },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

it('默认 combined，空值与未知模式在启动前报错', () => {
  expect(parseSyncService()).toBe('combined');
  for (const mode of ['', 'both', 'SYNC']) expect(() => parseSyncService(mode)).toThrow(/MICA_SYNC_SERVICE/);
});

it('两个实例共用账号校验值，错密码和缺少令牌均无法使用本实例的接口', async () => {
  for (const service of ['sync', 'workspace'] as const) {
    const call = await listen(service);
    const health = await call('/health', 'GET', undefined, null);
    expect(await health.json()).toEqual({ ok: true, auth: 'password', service });
    for (const token of [wrong.token, null]) {
      expect((await call('/v1/status', 'GET', undefined, token)).status).toBe(401);
      const path = service === 'sync' ? '/v2/handshake' : '/v1/remote/devices';
      expect((await call(path, 'POST', {}, token)).status).toBe(401);
    }
    expect(existsSync(join(root, service))).toBe(false);
    const status = await call('/v1/status');
    expect(status.status).toBe(200);
    if (service === 'workspace') expect(await status.json()).toEqual({ ok: true });
    else expect(await status.json()).toMatchObject({ ok: true, documents: 0, machines: 0, cursor: 0 });
  }
});

it('sync 可以分片存取文件，workspace 只登记设备；交叉路由均返回 404', async () => {
  const sync = await listen('sync');
  const workspace = await listen('workspace');
  const machineId = '11111111-2222-4333-8444-555555555555';
  const device = { machineId, name: 'worker', platform: 'linux' };
  expect((await workspace('/v1/remote/devices', 'POST', device)).status).toBe(200);
  expect((await (await workspace('/v1/remote/devices')).json()).devices).toHaveLength(1);
  for (const [method, path] of [
    ['POST', '/v1/remote/devices'],
    ['GET', '/v1/remote/devices'],
    ['POST', '/v1/remote/channels'],
    ['DELETE', `/v1/remote/devices/${machineId}`],
    ['GET', '/v1/remote/channels/a/frames'],
  ])
    expect((await sync(path, method)).status).toBe(404);

  const upload = {
    key: 'config.json',
    kind: 'config',
    machineId,
    hash: sha256Hex('abc'),
    updatedAt: new Date().toISOString(),
    baseVersion: 0,
    parts: 1,
    size: 3,
    partBytes: 3,
  };
  const started = await sync('/v2/uploads', 'POST', upload);
  expect(started.status).toBe(200);
  const { uploadId } = await started.json();
  const part = `/v2/uploads/${uploadId}/parts?index=0`;
  const commit = `/v2/uploads/${uploadId}/commit`;
  expect((await sync(part, 'PUT', 'abc')).status).toBe(200);
  expect((await sync(commit, 'POST')).status).toBe(200);
  const chunk = '/v2/documents/chunk?key=config.json';
  expect(await (await sync(chunk)).json()).toMatchObject({ data: 'YWJj' });
  for (const [method, path] of [
    ['POST', '/v2/handshake'],
    ['GET', '/v2/changes'],
    ['GET', '/v2/documents?key=config.json'],
    ['PUT', '/v2/documents'],
    ['DELETE', '/v2/documents'],
    ['GET', chunk],
    ['POST', '/v2/uploads'],
    ['GET', part],
    ['PUT', part],
    ['POST', commit],
    ['POST', '/v1/status'],
  ])
    expect((await workspace(path, method)).status).toBe(404);
  expect(await (await workspace('/v1/status')).json()).toEqual({ ok: true });
  expect(existsSync(join(root, 'workspace'))).toBe(false);
});

it('workspace 的后台定时清理不触碰同目录中已有的同步分片', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const leftover = join(root, 'workspace', 'uploads', allowed.accountId, 'partial');
  mkdirSync(leftover, { recursive: true });
  await listen('workspace');
  vi.advanceTimersByTime(31 * 60_000);
  expect(existsSync(leftover)).toBe(true);
});
