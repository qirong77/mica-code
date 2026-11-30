import { describe, expect, test } from 'vitest';
import { createSyncClient } from './client.js';

/**
 * 读路径的回归。
 *
 * 单次 GET 一份 3–5MB 的会话，响应体会在隧道里被截断——这不是假设，是线上
 * 实测：2700 个对象里有 3 个大会话读回来时 JSON 解析直接失败。客户端必须能
 * 退回分片读，否则「上传成功、另一台拉不回来」会一直存在。
 */

const KEY = 'sessions/big.json';
const CIPHERTEXT = Buffer.alloc(700 * 1024, 7).toString('base64');

function chunkOf(total: number, offset: number, length: number): string {
  const bytes = Buffer.from(CIPHERTEXT, 'base64').subarray(offset, offset + length);
  return bytes.toString('base64');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('combined service authentication', () => {
  test.each(['sync', 'workspace', 'combined'])('validates %s before sending credentials', async (service) => {
    const calls: Array<{ path: string; token: string | null }> = [];
    const client = createSyncClient({
      serverUrl: 'https://sync.test/mica-sync-api',
      token: 'test-token',
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push({ path, token: new Headers(init?.headers).get('x-mica-sync-token') });
        return jsonResponse(path.endsWith('/health') ? { ok: true, auth: 'password', service } : { ok: true });
      },
    });
    const verify = client.verifyPassword('combined');
    if (service === 'combined') {
      await verify;
      expect(calls).toEqual([
        { path: '/mica-sync-api/health', token: null },
        { path: '/mica-sync-api/v1/status', token: 'test-token' },
      ]);
    } else {
      await expect(verify).rejects.toThrow();
      expect(calls).toEqual([{ path: '/mica-sync-api/health', token: null }]);
    }
  });
});

describe('chunked transfers', () => {
  const upload = {
    key: KEY,
    kind: 'session' as const,
    hash: 'test-hash',
    size: 6,
    updatedAt: '2026-01-01T00:00:00Z',
    machineId: 'machine-a',
    baseVersion: 0,
    sealed: { algorithm: 'aes-256-gcm' as const, iv: 'iv', tag: 'tag', ciphertext: 'YWJjZGVm' },
  };

  test('retries a dropped part and commit receipt using the original upload, index and bytes', async () => {
    const requests: string[] = [];
    const result = { ok: true, version: 1, hash: upload.hash };
    const uploadId = 'a'.repeat(32);
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/uploads') {
          requests.push('begin');
          return jsonResponse({ uploadId, parts: 2 });
        }
        expect(url.pathname).toContain(`/uploads/${uploadId}/`);
        if (url.pathname.endsWith('/parts')) {
          const index = Number(url.searchParams.get('index'));
          const request = `${index}:${JSON.parse(String(init?.body)).data}`;
          const first = !requests.includes(request);
          requests.push(request);
          if (index === 1 && first) throw new TypeError('connection closed');
          return jsonResponse({ ok: true, received: index });
        }
        requests.push('commit');
        return requests.filter((r) => r === 'commit').length === 1
          ? new Response('gateway timeout', { status: 504 })
          : jsonResponse(result);
      },
    });
    expect(await client.pushDocumentChunked(upload, 4)).toEqual(result);
    expect(requests).toEqual(['begin', '0:YWJj', '1:ZGVm', '1:ZGVm', 'commit', 'commit']);
  });

  test('stops after an access denial or local disconnect', async () => {
    for (const disconnect of [false, true]) {
      const stop = new AbortController();
      let parts = 0;
      const client = createSyncClient({
        serverUrl: 'https://sync.test',
        token: 't',
        signal: stop.signal,
        fetchImpl: async (url) => {
          if (String(url).endsWith('/uploads')) return jsonResponse({ uploadId: 'a'.repeat(32), parts: 2 });
          parts++;
          if (disconnect) {
            stop.abort();
            throw new TypeError('connection closed');
          }
          return new Response('access denied', { status: 403 });
        },
      });
      await expect(client.pushDocumentChunked(upload, 4)).rejects.toThrow();
      expect(parts).toBe(1);
    }
  });
});

describe('sync client 读取', () => {
  test('单次 GET 正文被截断时退回分片读', async () => {
    const calls: string[] = [];
    const total = Buffer.from(CIPHERTEXT, 'base64').length;

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      if (url.includes('/v1/documents?')) {
        // 模拟隧道截断：JSON 只出来一半，parse 会抛。
        return new Response('{"document":{"key":"sessions/big.json","sea', { status: 200 });
      }
      if (url.includes('/v1/documents/chunk')) {
        const params = new URL(url).searchParams;
        const offset = Number(params.get('offset'));
        const length = Number(params.get('length'));
        return jsonResponse({
          key: KEY,
          kind: 'session',
          hash: 'abc',
          size: total,
          updatedAt: '2026-11-29T00:00:00.000Z',
          version: 3,
          machineId: 'machine-a',
          algorithm: 'aes-256-gcm',
          iv: 'aXY=',
          tag: 'dGFn',
          total,
          offset,
          data: chunkOf(total, offset, length),
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const client = createSyncClient({ serverUrl: 'https://sync.test', token: 't', fetchImpl });
    const record = await client.getDocument(KEY);

    expect(record).not.toBeNull();
    expect(record?.version).toBe(3);
    expect(record?.sealed?.ciphertext).toBe(CIPHERTEXT);
    // 一次整份 GET 失败 + 至少三片（700KB / 256KB）。
    expect(calls.filter((url) => url.includes('/chunk')).length).toBeGreaterThanOrEqual(3);
  });

  test('rejects an incomplete slice before returning document bytes', async () => {
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      fetchImpl: async (input) => {
        if (!String(input).includes('/chunk?')) return new Response('{');
        return jsonResponse({ key: KEY, total: 40, offset: 0, version: 1, hash: 'h', data: 'YQ==' });
      },
    });
    await expect(client.getDocument(KEY)).rejects.toThrow('文档分片长度不符');
  });

  test('文档不存在时返回 null，而不是无限重试', async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/documents?')) return jsonResponse({ document: null });
      return jsonResponse({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const client = createSyncClient({ serverUrl: 'https://sync.test', token: 't', fetchImpl });
    expect(await client.getDocument('sessions/missing.json')).toBeNull();
  });

  test('小文档直接走单次 GET，不额外发分片请求', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      return jsonResponse({
        document: {
          key: 'config.json',
          kind: 'config',
          hash: 'h',
          size: 10,
          updatedAt: '2026-11-29T00:00:00.000Z',
          version: 1,
          machineId: 'machine-a',
          sealed: { algorithm: 'aes-256-gcm', iv: 'aXY=', tag: 'dGFn', ciphertext: 'AAAA' },
        },
      });
    }) as unknown as typeof fetch;

    const client = createSyncClient({ serverUrl: 'https://sync.test', token: 't', fetchImpl });
    const record = await client.getDocument('config.json');

    expect(record?.sealed?.ciphertext).toBe('AAAA');
    expect(calls.filter((url) => url.includes('/chunk')).length).toBe(0);
  });
});
