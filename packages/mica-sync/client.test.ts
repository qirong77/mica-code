import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { createLegacySyncClient as createSyncClient } from './client.js';

const KEY = 'sessions/big.json';
const BYTES = Buffer.alloc(700 * 1024, 7);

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
    content: 'YWJjZGVm',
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
        if (url.pathname === '/v2/uploads') {
          requests.push('begin');
          return jsonResponse({ uploadId, parts: 2, missing: [0, 1] });
        }
        expect(url.pathname).toContain(`/uploads/${uploadId}/`);
        if (url.pathname.endsWith('/parts')) {
          const index = Number(url.searchParams.get('index'));
          const request = `${index}:${Buffer.from(init?.body as Uint8Array).toString('base64')}`;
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
    expect(await client.pushDocumentChunked(upload, 3)).toEqual(result);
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
          if (String(url).endsWith('/uploads'))
            return jsonResponse({ uploadId: 'a'.repeat(32), parts: 2, missing: [0, 1] });
          parts++;
          if (disconnect) {
            stop.abort();
            throw new TypeError('connection closed');
          }
          return new Response('access denied', { status: 403 });
        },
      });
      await expect(client.pushDocumentChunked(upload, 3)).rejects.toThrow();
      expect(parts).toBe(1);
    }
  });

  test('rejects a declared length shorter than the last base64 quartet', async () => {
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      fetchImpl: async () => {
        throw new Error('unexpected request');
      },
    });
    await expect(client.pushDocumentChunked({ ...upload, size: 4 }, 2)).rejects.toThrow('文档长度不符');
  });
});

describe('chunked reads', () => {
  const header = {
    key: KEY,
    hash: createHash('sha256').update(BYTES).digest('hex'),
    size: BYTES.length,
    kind: 'session',
    updatedAt: '2026-11-29T00:00:00Z',
    version: 3,
    machineId: 'machine-a',
  };
  test('retries a truncated JSON slice at its offset and verifies the assembled bytes', async () => {
    const offsets: number[] = [];
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      fetchImpl: async (url) => {
        const { pathname, searchParams } = new URL(String(url));
        expect(pathname).toBe('/v2/documents/chunk');
        const offset = Number(searchParams.get('offset'));
        const length = Number(searchParams.get('length'));
        offsets.push(offset);
        if (offset && offsets.length === 2) return new Response('{');
        return Response.json({ ...header, offset, data: BYTES.subarray(offset, offset + length).toString('base64') });
      },
    });
    expect(await client.getDocument(KEY)).toEqual({ ...header, content: BYTES.toString('base64') });
    expect(offsets.length).toBe(4);
    expect(offsets[1]).toBe(offsets[2]);
  });
  test.each([
    [1, '', '文档分片长度不符'],
    [1, 'YQ==', '文档哈希不符'],
  ] as const)('rejects invalid bytes', async (size, data, message) => {
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      fetchImpl: async () => Response.json({ ...header, size, offset: 0, data }),
    });
    await expect(client.getDocument(KEY)).rejects.toThrow(message);
  });
  test('distinguishes a missing document from an old server without v2 routes', async () => {
    const read = (code: string) =>
      createSyncClient({
        serverUrl: 'https://sync.test',
        token: 't',
        fetchImpl: async () => jsonResponse({ code }, 404),
      }).getDocument(KEY);
    expect(await read('document_not_found')).toBeNull();
    await expect(read('not_found')).rejects.toThrow('404');
  });
});

/**
 * 超时与取消都会让 `fetch` 抛同一句 `This operation was aborted`。用户看不出来
 * 是「服务器没回」还是「我们自己停了」，所以这两条必须分开说。
 */
describe('等待预算', () => {
  const hang = (before?: () => void) => (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException('This operation was aborted', 'AbortError'));
      init?.signal?.addEventListener('abort', fail);
      if (init?.signal?.aborted) fail();
      before?.();
    });

  test('整轮预算用完时说清等了多久、是哪一次请求', async () => {
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      timeoutMs: 20,
      fetchImpl: hang(),
    });
    await expect(client.status()).rejects.toMatchObject({
      name: 'TimeoutError',
      status: 504,
      message: '服务器 20 毫秒未响应（GET /v2/status）',
    });
  });

  test('调用方取消保持 AbortError，不冒充超时', async () => {
    const stop = new AbortController();
    const client = createSyncClient({
      serverUrl: 'https://sync.test',
      token: 't',
      signal: stop.signal,
      timeoutMs: 5_000,
      fetchImpl: hang(() => stop.abort()),
    });
    await expect(client.status()).rejects.toMatchObject({ name: 'AbortError' });
  });
});
