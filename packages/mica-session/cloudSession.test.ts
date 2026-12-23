import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PI_MESSAGE_FORMAT } from '@packages/mica-common/messageFormat.js';
import { CloudSessionClient, CloudSessionError, CloudSessionStore, CloudTurnLease } from './cloudSession.js';
import { brotliDecompressSync } from 'node:zlib';
import {
  obfuscateMicaWire,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_HEADER,
  MICA_WIRE_VERSION,
} from '@packages/mica-common/wireObfuscation.js';

function wireResponse(value: unknown, status = 200): Response {
  return new Response(obfuscateMicaWire(new TextEncoder().encode(JSON.stringify(value))), {
    status,
    headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
  });
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function slowWireResponse(value: unknown, chunkSize: number, chunkDelayMs: number): Response {
  const bytes = obfuscateMicaWire(new TextEncoder().encode(JSON.stringify(value)));
  return new Response(new ReadableStream({
    async start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        if (offset > 0) await sleep(chunkDelayMs);
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  }), {
    headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
  });
}
function wireRequestBody(init: RequestInit): Record<string, unknown> {
  const headers = new Headers(init.headers);
  const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body));
  const xored = obfuscateMicaWire(bytes);
  const plain = headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR ? brotliDecompressSync(xored) : xored;
  return JSON.parse(new TextDecoder().decode(plain)) as { machineId: string; machineName: string };
}

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('CloudSessionClient', () => {
  it('coalesces concurrent full-session reads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const metadata = {
      codecVersion: 1,
      messageFormat: PI_MESSAGE_FORMAT,
      providerId: 'test',
      protocol: 'openai',
      model: 'test',
      effort: 'medium',
      role: 'default',
    };
    const client = {
      detail: vi.fn(async () => {
        await gate;
        return { session: { id: 's', revision: 1 }, metadata, messages: [] };
      }),
      get: vi.fn(),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const first = store.read('s');
    const second = store.read('s');
    release();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(client.detail).toHaveBeenCalledTimes(1);
  });

  it('does not let a detail read that started before a checkpoint move the baseline backwards', async () => {
    const metadata = {
      codecVersion: 1,
      messageFormat: PI_MESSAGE_FORMAT,
      providerId: 'test',
      protocol: 'openai',
      model: 'test',
      effort: 'medium',
      role: 'default',
    };
    let detailCalls = 0;
    let releaseStale!: () => void;
    const stale = new Promise<void>((resolve) => { releaseStale = resolve; });
    const client = {
      detail: vi.fn(async () => {
        detailCalls += 1;
        if (detailCalls === 1) return { session: { id: 's', revision: 2 }, metadata, messages: [], usageEvents: [] };
        await stale;
        return { session: { id: 's', revision: 1 }, metadata, messages: [], usageEvents: [] };
      }),
      lease: vi.fn(async () => ({ id: 'lease', revision: 2, usageCount: 0 })),
      checkpoint: vi.fn(async (_id: string, body: { expectedRevision: number }) => body.expectedRevision + 1),
      release: vi.fn(async () => {}),
      get: vi.fn(),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const initial = await store.read('s');
    expect(initial?.revision).toBe(2);
    const lease = (await store.acquire('s'))!;
    const staleRead = store.read('s');
    store.stage({ ...initial!, updatedAt: new Date().toISOString() });
    await store.flush('s');
    expect(store.load('s')?.revision).toBe(3);
    releaseStale();
    await expect(staleRead).resolves.toMatchObject({ revision: 3 });
    expect(store.load('s')?.revision).toBe(3);
    await store.release(lease);
  });

  it('reads the light history projection for listings without touching detail', async () => {
    const metadata = {
      codecVersion: 1,
      messageFormat: PI_MESSAGE_FORMAT,
      providerId: 'test',
      protocol: 'openai',
      model: 'test',
      effort: 'medium',
      role: 'default',
    };
    const client = {
      history: vi.fn(async () => ({ session: { id: 's', revision: 2 }, metadata, messages: [] })),
      detail: vi.fn(async () => {
        throw new Error('detail must not be used for list reads');
      }),
      get: vi.fn(),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const session = await store.readForList('s');
    expect(session?.id).toBe('s');
    expect(client.history).toHaveBeenCalledWith('s');
    expect(client.detail).not.toHaveBeenCalled();
  });

  it.each(['Session not found', 'Route not found'])(
    'does not fetch full detail when the history endpoint returns 404 (%s)',
    async (message) => {
      const transport = vi.fn(async (_url: URL) =>
        wireResponse({ ok: false, error: { code: 'not_found', message } }, 404),
      );
      const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
      const store = new CloudSessionStore(client);

      await expect(store.readForList('s')).resolves.toBeNull();
      expect(transport.mock.calls.map(([url]) => url.pathname + url.search)).toEqual([
        '/v1/sessions/s/history?meta=1',
      ]);
    },
  );

  it('propagates non-404 history errors to the listing caller', async () => {
    const transport = vi.fn(async () => wireResponse({ ok: false, error: { code: 'unauthorized' } }, 401));
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    const store = new CloudSessionStore(client);

    await expect(store.readForList('s')).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retries a transient read failure without replaying writes', async () => {
    let reads = 0;
    const transport = vi.fn(async (url: URL, _init?: RequestInit) => {
      if (url.pathname === '/v1/sessions/s') {
        reads++;
        if (reads === 1) throw new Error('socket reset');
      }
      return wireResponse({ ok: true, data: { id: 's' } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.detail('s')).resolves.toEqual({ id: 's' });
    expect(reads).toBe(2);
  });

  it('coalesces concurrent running lease polls', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transport = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe('/v1/sessions/running');
      await gate;
      return wireResponse({ ok: true, data: { sessionIds: ['s'] } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    const first = client.running();
    const second = client.running();
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { sessionIds: ['s'] },
      { sessionIds: ['s'] },
    ]);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('reads lightweight metadata without downloading the session body', async () => {
    const transport = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe('/v1/sessions/s/meta');
      return wireResponse({
        ok: true,
        data: {
          id: 's',
          revision: 12,
          messageCount: 9,
          usageCount: 4,
          turnTimings: [{ startedAt: 'a', endedAt: 'b', outcome: 'completed' }],
        },
      });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.meta('s')).resolves.toMatchObject({
      id: 's',
      revision: 12,
      messageCount: 9,
      usageCount: 4,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('requests system prompts on demand through metadata', async () => {
    const transport = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe('/v1/sessions/s/meta');
      expect(url.search).toBe('?timings=1&prompt=1');
      return wireResponse({
        ok: true,
        data: {
          id: 's',
          revision: 12,
          role: 'default',
          systemPrompt: '<system>prompt</system>',
        },
      });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.meta('s', {
      includeTurnTimings: true,
      includeSystemPrompt: true,
    })).resolves.toMatchObject({
      revision: 12,
      role: 'default',
      systemPrompt: '<system>prompt</system>',
    });
  });

  it('does not retry a deterministic TLS certificate verification failure', async () => {
    const transport = vi.fn(async () => {
      throw new Error('unknown certificate verification error');
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000)).rejects.toMatchObject({
      status: 0,
      code: 'tls_certificate',
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retries a checkpoint with its stable idempotency key', async () => {
    let attempts = 0;
    const transport = vi.fn(async (url: URL, _init?: RequestInit) => {
      if (url.pathname.endsWith('/checkpoint') && ++attempts === 1) throw new Error('socket reset');
      return wireResponse({ ok: true, data: { revision: 2 } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.checkpoint('s', { idempotencyKey: 'stable', expectedRevision: 1 })).resolves.toBe(2);
    expect(transport).toHaveBeenCalledTimes(2);
    const bodies = transport.mock.calls.map(([, init]) => wireRequestBody(init as RequestInit));
    expect(bodies[1]).toMatchObject({ idempotencyKey: 'stable', expectedRevision: 1 });
  });

  it('confirms a truncated ACK only for keyed checkpoints with a fresh trace per attempt', async () => {
    const traces: (string | null)[] = [];
    const transport = vi.fn(async (_url: URL, init: RequestInit) => {
      traces.push(new Headers(init.headers).get('x-mica-trace'));
      if (traces.length === 2) return wireResponse({ ok: true, data: { revision: 3 } });
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('disconnected')); } }),
        { headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.checkpoint('s', { idempotencyKey: 'same', expectedRevision: 2 })).resolves.toBe(3);
    expect(wireRequestBody(transport.mock.calls[0]![1])).toEqual(wireRequestBody(transport.mock.calls[1]![1]));
    await expect(client.checkpoint('s', { expectedRevision: 3 })).rejects.toThrow(/response body/);
    expect(traces).toHaveLength(3);
    expect(traces).not.toContain(null);
    expect(new Set(traces).size).toBe(3);
  });

  it('replays a checkpoint after a transient gateway failure', async () => {
    let attempts = 0;
    const transport = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('/checkpoint') && ++attempts === 1)
        return wireResponse({ ok: false, error: { message: 'bad gateway' } }, 502);
      return wireResponse({ ok: true, data: { revision: 2 } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.checkpoint('s', { idempotencyKey: 'stable', expectedRevision: 1 })).resolves.toBe(2);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('reports the checkpoint replay count when both attempts fail', async () => {
    const transport = vi.fn(async () => {
      throw new Error('socket reset');
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(
      client.checkpoint('s', { idempotencyKey: 'stable', expectedRevision: 1 }),
    ).rejects.toThrow(/attempt 2\/2/);
    // Two checkpoint attempts plus a bounded, retried read-only receipt probe.
    expect(transport).toHaveBeenCalledTimes(5);
  });

  it('reconciles a lost checkpoint ACK from the durable receipt without replaying a third write', async () => {
    const transport = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('/checkpoint')) throw new Error('socket reset after commit');
      if (url.pathname.endsWith('/checkpoint-receipt')) return wireResponse({ ok: true, data: { revision: 7, createdAt: 123 } });
      throw new Error(`unexpected ${url.pathname}`);
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.checkpoint('s', { idempotencyKey: 'stable', expectedRevision: 6 })).resolves.toBe(7);
    expect(transport.mock.calls.filter(([url]) => (url as URL).pathname.endsWith('/checkpoint')).length).toBe(2);
    expect(transport.mock.calls.at(-1)?.[0]).toMatchObject({ pathname: '/v1/sessions/s/checkpoint-receipt' });
  });

  it('reconciles a keyed checkpoint when both successful HTTP bodies are lost', async () => {
    const transport = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('/checkpoint')) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new Error('response body disconnected')); }
        }), { status: 200, headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION } });
      }
      if (url.pathname.endsWith('/checkpoint-receipt')) {
        return wireResponse({ ok: true, data: { revision: 8, createdAt: 456 } });
      }
      throw new Error(`unexpected ${url.pathname}`);
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.checkpoint('s', { idempotencyKey: 'stable', expectedRevision: 7 })).resolves.toBe(8);
    expect(transport.mock.calls.filter(([url]) => (url as URL).pathname.endsWith('/checkpoint')).length).toBe(2);
    expect(transport.mock.calls.at(-1)?.[0]).toMatchObject({ pathname: '/v1/sessions/s/checkpoint-receipt' });
  });

  it('sends tool-result compaction as a small revisioned command', async () => {
    const transport = vi.fn(async (url: URL, _init?: RequestInit) => {
      expect(url.pathname).toBe('/v1/sessions/s/compact');
      return wireResponse({ ok: true, data: { revision: 8 } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.compactToolResults('s', 'lease-1', 7)).resolves.toBe(8);
    expect(wireRequestBody(transport.mock.calls[0]?.[1] as RequestInit)).toMatchObject({
      leaseId: 'lease-1',
      expectedRevision: 7,
      toolResultsOnly: true,
    });
  });

  it('retries content-addressed object uploads', async () => {
    const hash = 'a'.repeat(64);
    let attempts = 0;
    const transport = vi.fn(async (url: URL, _init?: RequestInit) => {
      if (url.pathname === '/v1/objects' && ++attempts === 1) throw new Error('socket reset');
      return wireResponse({ ok: true, data: { hash } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.put(new Uint8Array([1, 2, 3]), hash)).resolves.toBe(hash);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('retries an idempotent lease when the socket closes before the response', async () => {
    let attempts = 0;
    const transport = vi.fn(async (url: URL, _init?: RequestInit) => {
      if (url.pathname === '/v1/sessions/s/lease' && ++attempts === 1)
        throw new Error('The socket connection was closed unexpectedly');
      return wireResponse({ ok: true, data: { id: 'lease-1', revision: 3 } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000)).resolves.toMatchObject({ id: 'lease-1', revision: 3 });
    expect(attempts).toBe(2);
  });

  it('returns the request trace when a lease deadline ends retries', async () => {
    const traces: string[] = [];
    const transport = vi.fn(async (_url: URL, init?: RequestInit) => {
      const trace = new Headers(init?.headers).get('x-mica-trace');
      if (trace) traces.push(trace);
      await new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
      throw new Error('unreachable');
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000, { timeoutMs: 10, deadlineMs: 20 })).rejects.toMatchObject({
      code: 'timeout',
      trace: expect.any(String),
    });
    expect(traces).toHaveLength(1);
  });

  it('uses an inactivity timeout for response bodies instead of the header timeout', async () => {
    const transport = vi.fn(async () => slowWireResponse(
      { ok: true, data: { id: 'lease-1', revision: 3 } },
      6,
      5,
    ));
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000, { timeoutMs: 20 })).resolves.toMatchObject({
      id: 'lease-1',
      revision: 3,
    });
  });

  it('reports a stalled response body with its trace', async () => {
    const transport = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
    }), {
      headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
    }));
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000, { timeoutMs: 20, deadlineMs: 60 })).rejects.toMatchObject({
      code: 'response_body',
      trace: expect.any(String),
      message: expect.stringContaining('timed out'),
    });
  });

  it('retries an idempotent request after a stalled response body', async () => {
    let attempts = 0;
    const transport = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      }), {
        headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
      });
      return wireResponse({ ok: true, data: { id: 'lease-after-retry', revision: 4 } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000, { timeoutMs: 20, deadlineMs: 1_000 })).resolves.toMatchObject({
      id: 'lease-after-retry',
      revision: 4,
    });
    expect(attempts).toBe(2);
  });

  it('uses the server trace from an error response', async () => {
    const serverTrace = '11111111-1111-4111-8111-111111111111';
    const transport = vi.fn(async () => {
      const response = wireResponse({ ok: false, error: { code: 'lease_conflict', message: 'busy' } }, 409);
      response.headers.set('x-mica-trace', serverTrace);
      return response;
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.lease('s', 'owner', 30_000)).rejects.toMatchObject({
      code: 'lease_conflict',
      trace: serverTrace,
      message: expect.stringContaining(`trace=${serverTrace}`),
    });
  });

  it('adopts an existing session when a create response is lost instead of replaying the INSERT', async () => {
    let creates = 0;
    const transport = vi.fn(async (url: URL, init?: RequestInit) => {
      if (url.pathname === '/v1/sessions' && init?.method === 'POST') {
        creates++;
        throw new Error('The socket connection was closed unexpectedly');
      }
      return wireResponse({ ok: true, data: { session: { id: 's', revision: 7 }, messages: [] } });
    });
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    const session = {
      version: 1,
      id: 's',
      title: 'Draft',
      cwd: '/',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      turnState: 'completed',
      snapshot: {} as never,
    };
    await expect(client.create(session as never)).resolves.toBe(7);
    // The INSERT must never be replayed blind: a lost ACK is resolved by reading.
    expect(creates).toBe(1);
  });

  it('does not fail a turn when the lease release cannot be confirmed', async () => {
    const transport = vi.fn(async () =>
      wireResponse({ ok: true, data: { released: true } })
    );
    const client = new CloudSessionClient('http://127.0.0.1:9877', '', transport as unknown as typeof fetch);
    await expect(client.release('s', 'lease-1')).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);

    const offline = vi.fn(async (url: URL) => {
      if (url.pathname === '/v1/sessions/s/lease') throw new Error('socket closed');
      throw new Error('unexpected request');
    });
    const unreachable = new CloudSessionClient('http://127.0.0.1:9877', '', offline as unknown as typeof fetch);
    await expect(unreachable.release('s', 'lease-1')).resolves.toBeUndefined();
  });

  it('uses a public HTTP mica-server URL without an authorization header', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-session-service-'));
    homes.push(home);
    mkdirSync(join(home, 'plugin-settings'));
    writeFileSync(
      join(home, 'plugin-settings', 'mica-server.json'),
      JSON.stringify({
        serverUrl: 'http://sessions.example/install',
        machineName: 'My Mac',
        token: 'must-ignore',
      }),
    );
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'stale-env-token');
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/machines/register')) {
        const body = wireRequestBody(init) as { machineId: string; machineName: string };
        return wireResponse({ ok: true, data: { machineId: body.machineId, machineName: body.machineName } });
      }
      if (init.method === 'DELETE') return wireResponse({ ok: true, data: { deleted: true } });
      return wireResponse({ ok: true, data: { session: { id: 's', revision: 0 }, messages: [] } });
    });
    const client = new CloudSessionClient(undefined, undefined, transport as unknown as typeof fetch);
    await client.detail('s');
    await client.delete('s', 4, 'lease-1');
    expect(transport.mock.calls.map(([url]) => url.href)).toEqual([
      'http://sessions.example/install/v1/machines/register',
      'http://sessions.example/install/v1/sessions/s',
      'http://sessions.example/install/v1/sessions/s',
    ]);
    expect(transport.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE' });
    const deleteBody = wireRequestBody(transport.mock.calls[2]?.[1] as RequestInit);
    expect(deleteBody).toMatchObject({ expectedRevision: 4, leaseId: 'lease-1' });
    for (const [, init] of transport.mock.calls) expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it('reuses a leased baseline only while both content and usage are unchanged', async () => {
    let revision = 7;
    let usageCount = 0;
    const metadata = {
      codecVersion: 1, messageFormat: PI_MESSAGE_FORMAT, providerId: 'test',
      protocol: 'openai', model: 'test', effort: 'medium', role: 'default',
    };
    const client = {
      detail: vi.fn(async () => ({
        session: { id: 's', revision }, metadata, messages: [],
        usageEvents: usageCount ? [{ idempotencyKey: 'out-of-band' }] : [],
      })),
      lease: vi.fn(async () => ({ id: 'lease', revision, usageCount })),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
    const load = async () => {
      const lease = (await store.acquire('s'))!;
      try {
        return await store.refresh('s', lease);
      } finally {
        await store.release(lease);
      }
    };
    expect((await load())?.revision).toBe(7);
    expect((await load())?.revision).toBe(7);
    expect(client.detail).toHaveBeenCalledTimes(1);
    usageCount++;
    expect((await load())?.revision).toBe(7);
    expect(client.detail).toHaveBeenCalledTimes(2);
    revision++;
    expect((await load())?.revision).toBe(8);
    expect(client.detail).toHaveBeenCalledTimes(3);
  });

  it('distinguishes a broken HTTP 200 body from an acknowledgement error', async () => {
    const transport = async () => new Response(new ReadableStream({
      start: (controller) => controller.error(new Error('body disconnected')),
    }), { headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION } });
    await expect(new CloudSessionClient('https://sessions.example', '', transport as unknown as typeof fetch).detail('s'))
      .rejects.toThrow(/response body could not be read or decoded \(HTTP 200;/);
  });

  it('deletes a discarded cloud draft before releasing its lease', async () => {
    const client = {
      create: vi.fn(async () => 1),
      lease: vi.fn(async () => 'lease-1'),
      delete: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const lease = await store.acquire('draft', {
      version: 1,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed',
      snapshot: {} as never,
    });
    expect(lease).not.toBeNull();
    expect(store.delete('draft')).toBe(true);
    await store.release(lease!);
    expect(client.delete).toHaveBeenCalledWith('draft', 1, 'lease-1');
    expect(client.release).toHaveBeenCalledWith('draft', 'lease-1');
  });

  it('does not leave a replacement lease behind when recovery races with release', async () => {
    let resolveRecovery!: (value: { id: string; revision: number; usageCount: number }) => void;
    const recovery = new Promise<{ id: string; revision: number; usageCount: number }>((resolve) => {
      resolveRecovery = resolve;
    });
    const client = {
      lease: vi.fn().mockReturnValue(recovery),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease(
      's',
      'old',
      client as unknown as CloudSessionClient,
      'owner',
      30_000,
      false,
      1,
      0,
    );
    const recovering = lease.recover();
    await Promise.resolve();
    const releasing = lease.release();
    resolveRecovery({ id: 'new', revision: 1, usageCount: 0 });
    await expect(recovering).resolves.toBeUndefined();
    await releasing;
    expect(client.release).toHaveBeenCalledWith('s', 'new');
  });

  it('retries a failed draft deletion on the next lease instead of losing the tombstone', async () => {
    const client = {
      create: vi.fn(async () => 1),
      lease: vi.fn().mockResolvedValueOnce('lease-1').mockResolvedValueOnce('lease-2'),
      delete: vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(undefined),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = {
      version: 1 as const,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed' as const,
      snapshot: {} as never,
    };
    const first = await store.acquire('draft', draft);
    expect(first).not.toBeNull();
    expect(store.delete('draft')).toBe(true);
    await expect(store.release(first!)).rejects.toThrow('network');

    const second = await store.acquire('draft');
    expect(second).not.toBeNull();
    await store.release(second!);
    expect(client.delete).toHaveBeenCalledTimes(2);
    expect(client.delete).toHaveBeenLastCalledWith('draft', 1, 'lease-2');
  });

  it.each([true, false])('bounds and deduplicates object uploads before checkpoint (failure=%s)', async (fail) => {
    let active = 0;
    let max = 0;
    let revision = 0;
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease', revision, usageCount: 0 })),
      release: vi.fn(async () => {}),
      detail: vi.fn(),
      put: vi.fn(async (bytes: Uint8Array, hash: string) => {
        max = Math.max(max, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        if (fail && bytes[0] === 98) throw new Error('upload failed');
        return hash;
      }),
      checkpoint: vi.fn(async () => {
        expect(active).toBe(0);
        return ++revision;
      }),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = {
      version: 1 as const, id: 'draft', title: 'test', cwd: '/', turnState: 'completed' as const,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT, conversationMessages: [], usageHistory: [],
        messages: [...'abcdefa'].map((c) => ({ role: 'user', timestamp: 1, content: c.repeat(70000) })),
      } as never,
    };
    const lease = (await store.acquire('draft', draft))!;
    store.stage(draft);
    if (fail) {
      await expect(store.flush('draft')).rejects.toThrow('upload failed');
      expect(client.checkpoint).not.toHaveBeenCalled();
    } else {
      await store.flush('draft');
      expect(client.put).toHaveBeenCalledTimes(6);
      expect(client.checkpoint).toHaveBeenCalledOnce();
    }
    expect(max).toBe(3);
    expect(active).toBe(0);
    await store.release(lease);
    if (!fail) {
      const next = (await store.acquire('draft'))!;
      expect((await store.refresh('draft', next))?.revision).toBe(1);
      expect(client.detail).not.toHaveBeenCalled();
      await store.release(next);
    }
  });

  it('checkpoints an image placeholder instead of uploading bytes', async () => {
    const client = {
      create: vi.fn(async () => 1),
      lease: vi.fn(async () => 'lease-1'),
      put: vi.fn(async () => 'f'.repeat(64)),
      checkpoint: vi.fn(async (_id: string, _body: unknown) => 2),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
    const lease = await store.acquire('draft', {
      version: 1,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed',
      snapshot: {} as never,
    });
    expect(lease).not.toBeNull();
    store.stage({
      version: 1,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed',
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        messages: [{ role: 'user', timestamp: 1000, content: [{ type: 'image', mimeType: 'image/png', data: 'AP8BgA==' }] }],
        conversationMessages: [],
        usageHistory: [],
      } as never,
    });
    await store.flush('draft');

    expect(client.put).not.toHaveBeenCalled();
    const body = client.checkpoint.mock.calls[0]?.[1] as {
      idempotencyKey: string;
      messages: { parts: unknown[] }[];
    };
    expect(body.idempotencyKey).toEqual(expect.any(String));
    expect(body.messages[0]?.parts[0]).toMatchObject({
      partType: 'image',
      inlinePayload: '',
      mimeType: 'image/png',
      metadata: { localOnly: true },
    });
    await store.release(lease!);
  });

  it('reuses an image (localOnly) session on the next lease unless usage moved out of band', async () => {
    let revision = 0;
    let usageCount = 0;
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease', revision, usageCount })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: { expectedRevision: number }) => {
        revision = body.expectedRevision + 1;
        return revision;
      }),
      detail: vi.fn(async () => ({ session: { id: 's', revision }, messages: [], usageEvents: [] })),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = (at: string) => ({
      version: 1 as const,
      id: 's',
      title: 'img',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: at,
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        messages: [{ role: 'user' as const, timestamp: 1, content: [{ type: 'image', mimeType: 'image/png', data: 'AP8BgA==' }] }],
        conversationMessages: [],
        usageHistory: [],
      } as never,
    });
    const lease1 = (await store.acquire('s', draft('2026-12-19T00:00:01.000Z') as never))!;
    store.stage(draft('2026-12-19T00:00:01.000Z') as never);
    await store.flush('s');
    await store.release(lease1);

    // 下一轮 lease：revision 与 usage 都没变 → 直接用本地投影（含本机图片），不再整会话回读
    const lease2 = (await store.acquire('s'))!;
    const reused = await store.refresh('s', lease2);
    expect(client.detail).not.toHaveBeenCalled();
    expect(reused?.snapshot.messages).toHaveLength(1);
    expect(JSON.stringify(reused?.snapshot.messages)).toContain('"type":"image"');
    await store.release(lease2);

    // 同一内容 revision 但服务端 usage 多了一条（out-of-band）：仍须回读对账
    usageCount = 1;
    const lease3 = (await store.acquire('s'))!;
    await store.refresh('s', lease3);
    expect(client.detail).toHaveBeenCalledTimes(1);
    await store.release(lease3);
  });

  it('retains the exact compacted suffix when the lease has no sparse checkpoint capability', async () => {
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease', revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => Number(body.expectedRevision) + 1),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const tool = (text: string) => ({ role: 'toolResult', toolCallId: 'c1', timestamp: 2, toolName: 'test',
      isError: false, content: [{ type: 'text', text }] });
    const draft = (text: string) => ({
      version: 1 as const, id: 's', title: 'test', cwd: '/', turnState: 'completed' as const,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      snapshot: { messageFormat: PI_MESSAGE_FORMAT, usageHistory: [], conversationMessages: [],
        messages: [{ role: 'user', timestamp: 1, content: 'user' }, tool(text)] } as never,
    });
    const lease = (await store.acquire('s', draft('first')))!;
    try {
      store.stage(draft('first'));
      await store.flush('s');
      store.stage(draft('[Tool output cleared]'));
      await store.flushCompaction('s', 'clear');
      const body = client.checkpoint.mock.calls[1]![1];
      expect(body).toMatchObject({ keepMessages: 1, messages: [{ role: 'toolResult', parts: [
        { partType: 'tool_result', inlinePayload: '[Tool output cleared]' },
      ] }] });
      expect(body).not.toHaveProperty('compaction');
      expect(body).not.toHaveProperty('toolResultUpdates');
    } finally {
      await store.release(lease);
    }
  });

  it('rebases a checkpoint once when another committed write advanced the revision', async () => {
    let revision = 1;
    let checkpointCalls = 0;
    const metadata = {
      codecVersion: 1,
      messageFormat: PI_MESSAGE_FORMAT,
      providerId: 'test',
      protocol: 'openai',
      model: 'test',
      effort: 'medium',
      role: 'default',
    };
    const client = {
      detail: vi.fn(async () => ({
        session: { id: 's', revision },
        metadata,
        messages: [],
        usageEvents: [],
      })),
      lease: vi.fn(async () => ({ id: 'lease', revision, usageCount: 0 })),
      checkpoint: vi.fn(async (_id: string, _body: Record<string, unknown>) => {
        checkpointCalls += 1;
        if (checkpointCalls === 1) {
          revision = 2;
          throw new CloudSessionError(
            'session s content revision is 2; expected 1',
            409,
            'revision_conflict',
          );
        }
        revision = 3;
        return 3;
      }),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
    const lease = (await store.acquire('s'))!;
    const baseline = (await store.refresh('s', lease))!;
    store.stage({
      ...baseline,
      updatedAt: new Date().toISOString(),
      snapshot: {
        ...baseline.snapshot,
        messages: [{ role: 'user', timestamp: 1000, content: [{ type: 'text', text: 'after conflict' }] }],
        conversationMessages: [],
        usageHistory: [],
      },
    });

    await store.flush('s');

    expect(client.checkpoint).toHaveBeenCalledTimes(2);
    const first = client.checkpoint.mock.calls[0]![1] as {
      expectedRevision: number;
      idempotencyKey: string;
    };
    const second = client.checkpoint.mock.calls[1]![1] as {
      expectedRevision: number;
      idempotencyKey: string;
    };
    expect(first.expectedRevision).toBe(1);
    expect(second.expectedRevision).toBe(2);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(store.load('s')?.revision).toBe(3);
    await store.release(lease);
  });

  it('keeps unchanged turnTimings out of follow-up checkpoints via keepTurnTimings', async () => {
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease', revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => Number(body.expectedRevision) + 1),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const timings = (endedAt: number) => [{ rounds: [], startedAt: 1, endedAt, outcome: 'completed' as const }];
    const draft = (
      text: string,
      at: string,
      turnTimings: ReturnType<typeof timings>,
    ) => ({
      version: 1 as const,
      id: 's',
      title: 't',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: at,
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        usageHistory: [],
        conversationMessages: [],
        messages: [{ role: 'user' as const, timestamp: 1, content: text }],
        turnTimings,
      } as never,
    });
    const lease = (await store.acquire('s', draft('one', '2026-12-19T00:00:01.000Z', timings(2))))!;
    try {
      // 第一次：metadata 未知 → 完整发送（带 turnTimings）
      store.stage(draft('one', '2026-12-19T00:00:01.000Z', timings(2)));
      await store.flush('s');
      const first = client.checkpoint.mock.calls[0]![1] as Record<string, unknown>;
      expect(first.metadata).toMatchObject({ turnTimings: timings(2) });
      expect(first).not.toHaveProperty('keepTurnTimings');

      // 第二次：只有 updatedAt / 消息变了，turnTimings 没变 → 不带 turnTimings + keepTurnTimings
      store.stage(draft('two', '2026-12-19T00:00:02.000Z', timings(2)));
      await store.flush('s');
      const second = client.checkpoint.mock.calls[1]![1] as Record<string, unknown>;
      expect(second.keepTurnTimings).toBe(true);
      expect(second.metadata).not.toHaveProperty('turnTimings');
      expect(second.metadata).toMatchObject({ updatedAt: '2026-12-19T00:00:02.000Z' });

      // 第三次：metadata 与 turnTimings 都没变 → metadata 整个不带
      store.stage(draft('two', '2026-12-19T00:00:02.000Z', timings(2)));
      await store.flush('s');
      const third = client.checkpoint.mock.calls[2]![1] as Record<string, unknown>;
      expect(third).not.toHaveProperty('metadata');
      expect(third).not.toHaveProperty('keepTurnTimings');

      // 第四次：turnTimings 变了 → 重新发完整 metadata（含新 turnTimings）
      store.stage(draft('three', '2026-12-19T00:00:03.000Z', timings(9)));
      await store.flush('s');
      const fourth = client.checkpoint.mock.calls[3]![1] as Record<string, unknown>;
      expect(fourth.metadata).toMatchObject({ turnTimings: timings(9) });
      expect(fourth).not.toHaveProperty('keepTurnTimings');
    } finally {
      await store.release(lease);
    }
  });

  it('prewarms a dormant lease and claims it on send without another lease request', async () => {
    let leases = 0;
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: `lease-${++leases}`, revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => Number(body.expectedRevision) + 1),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = (text: string, at: string) => ({
      version: 1 as const,
      id: 's',
      title: 't',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: at,
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        usageHistory: [],
        conversationMessages: [],
        messages: [{ role: 'user' as const, timestamp: 1, content: text }],
      } as never,
    });
    // 先把会话落一次盘（模拟已有会话）
    const first = (await store.acquire('s', draft('one', '2026-12-19T00:00:01.000Z') as never))!;
    store.stage(draft('one', '2026-12-19T00:00:01.000Z') as never);
    await store.flush('s');
    await store.release(first);
    client.release.mockClear();
    // 预热：异步拿一份休眠租约
    const warm = await store.prewarm('s');
    expect(warm).toBeTruthy();
    expect(client.lease).toHaveBeenCalledTimes(2);
    // 重复预热直接复用，不再请求
    expect(await store.prewarm('s')).toBe(warm);
    expect(client.lease).toHaveBeenCalledTimes(2);
    // 发送：claim 同一份租约，不再多一次 lease 往返；随后照常 checkpoint
    const claimed = await store.acquire('s');
    expect(claimed).toBe(warm);
    expect(client.lease).toHaveBeenCalledTimes(2);
    store.stage(draft('two', '2026-12-19T00:00:02.000Z') as never);
    await store.flush('s');
    expect(claimed!.isDormant()).toBe(false);
    await store.release(claimed!);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('keeps maintenance (quiet) leases off the dormant prewarm lease and tags lease + renewal idle', async () => {
    let leases = 0;
    const client = {
      lease: vi.fn(async (_id: string, _owner: string, _ttl: number, _options?: Record<string, unknown>) => ({
        id: `lease-${++leases}`,
        revision: 0,
        usageCount: 0,
      })),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const warm = await store.prewarm('s');
    expect(warm).toBeTruthy();
    expect(client.lease).toHaveBeenLastCalledWith('s', expect.any(String), expect.any(Number), { warm: true });

    // 维护写入不借休眠的预热租约（借它做 checkpoint 会把它升成正式租约、点亮呼吸灯），
    // 而是另签一条带 idle: true 的安静租约。
    const quiet = (await store.acquire('s', undefined, { quiet: true }))!;
    expect(quiet).toBeTruthy();
    expect(quiet).not.toBe(warm);
    expect(client.lease).toHaveBeenCalledTimes(2);
    expect(client.lease.mock.calls[1]![3]).toEqual({ idle: true });
    expect(warm!.isDormant()).toBe(true);
    expect(client.release).not.toHaveBeenCalled(); // 丢弃休眠租约不发 release

    // 续租同样带 idle：服务端按同 owner 复用行时不能把 `idle:` 前缀摘成正式租约。
    await quiet.recover();
    expect(client.lease).toHaveBeenCalledTimes(3);
    expect(client.lease.mock.calls[2]![3]).toMatchObject({ idle: true });
    expect((quiet as unknown as { quiet: boolean }).quiet).toBe(true);
    await store.release(quiet);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('drops an expired prewarm lease without a release request and re-prewarms a fresh one', async () => {
    let n = 0;
    const client = {
      lease: vi.fn(async () => ({ id: `warm-${++n}`, revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const warm = await store.prewarm('s', 20);
    expect(warm?.isHeld()).toBe(true);
    await sleep(35);
    expect(warm?.isHeld()).toBe(false);
    const fresh = await store.prewarm('s', 20);
    expect(client.lease).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(warm);
    expect(fresh?.isHeld()).toBe(true);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('releases the lease inside the final checkpoint and skips the separate release request', async () => {
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease-rel', revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => Number(body.expectedRevision) + 1),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = {
      version: 1 as const,
      id: 's2',
      title: 't',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:01.000Z',
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        usageHistory: [],
        conversationMessages: [],
        messages: [{ role: 'user' as const, timestamp: 1, content: 'final' }],
      } as never,
    };
    const lease = (await store.acquire('s2', draft as never))!;
    store.stage(draft as never);
    await store.flush('s2', { release: true });
    expect(client.checkpoint.mock.calls[0]![1]).toMatchObject({ release: true });
    await store.release(lease);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('applies a release requested while another flush is in flight to its next checkpoint', async () => {
    const calls: Array<Record<string, unknown>> = [];
    let releaseFirstCheckpoint!: () => void;
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease-inflight', revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => {
        calls.push(body);
        if (calls.length === 1) await new Promise<void>((resolve) => (releaseFirstCheckpoint = resolve));
        return Number(body.expectedRevision) + 1;
      }),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = (text: string, at: string) => ({
      version: 1 as const,
      id: 's-release',
      title: 't',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: at,
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        usageHistory: [],
        conversationMessages: [],
        messages: [{ role: 'user' as const, timestamp: 1, content: text }],
      } as never,
    });
    const lease = (await store.acquire('s-release', draft('first', '2026-12-19T00:00:01.000Z') as never))!;
    // 第一次 flush（背景 checkpoint）还在飞
    store.stage(draft('first', '2026-12-19T00:00:01.000Z') as never);
    const inflight = store.flush('s-release');
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // 收尾时又 stage 了最终快照，并请求「这一笔顺手释放租约」：它排在在飞的 flush 后面
    store.stage(draft('final', '2026-12-19T00:00:02.000Z') as never);
    const finalFlush = store.flush('s-release', { release: true });
    releaseFirstCheckpoint();
    await Promise.all([inflight, finalFlush]);
    // 在飞的那次 flush 自己把最终快照带上 release:true 写了出去，没有等到「已无待写」而丢掉释放
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toHaveProperty('release');
    expect(calls[1]).toMatchObject({ release: true });
    await store.release(lease);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('ends the flush cleanly when a write is staged during the releasing checkpoint', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      create: vi.fn(async () => 0),
      lease: vi.fn(async () => ({ id: 'lease-late-write', revision: 0, usageCount: 0 })),
      release: vi.fn(async () => {}),
      checkpoint: vi.fn(async (_id: string, body: Record<string, unknown>) => {
        calls.push(body);
        if (calls.length === 1) {
          // 模拟插件在终态 checkpoint 在飞时又 stage 了一笔写入（例如自动起标题 / 记账）
          store.stage({
            ...(store.load('s-late') as never as Record<string, unknown>),
            updatedAt: '2026-12-19T00:00:03.000Z',
          } as never);
        }
        return Number(body.expectedRevision) + 1;
      }),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = {
      version: 1 as const,
      id: 's-late',
      title: 't',
      cwd: '/',
      turnState: 'completed' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:01.000Z',
      snapshot: {
        messageFormat: PI_MESSAGE_FORMAT,
        usageHistory: [],
        conversationMessages: [],
        messages: [{ role: 'user' as const, timestamp: 1, content: 'final' }],
      } as never,
    };
    const lease = (await store.acquire('s-late', draft as never))!;
    store.stage(draft as never);
    // 不抛出：租约已在 checkpoint 里释放，之后 stage 的写入不该让整轮变成保存失败
    await store.flush('s-late', { release: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ release: true });
    await store.release(lease);
    expect(client.release).not.toHaveBeenCalled();
  });
  it('waits for an in-flight prewarm instead of reporting the session busy', async () => {
    let resolveLease!: (value: { id: string; revision: number; usageCount: number }) => void;
    const leaseCall = new Promise<{ id: string; revision: number; usageCount: number }>((resolve) => {
      resolveLease = resolve;
    });
    const client = {
      lease: vi.fn(async () => await leaseCall),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const prewarmPromise = store.prewarm('s');
    // 预热请求还在路上时用户就按了发送：acquire 应该等它落定并 claim，而不是返回 null（误报 busy）
    const acquirePromise = store.acquire('s');
    resolveLease({ id: 'warm-inflight', revision: 0, usageCount: 0 });
    const [warm, claimed] = await Promise.all([prewarmPromise, acquirePromise]);
    expect(warm).toBeTruthy();
    expect(claimed).toBe(warm);
    expect(client.lease).toHaveBeenCalledTimes(1);
    expect(claimed!.isDormant()).toBe(false);
    await store.release(claimed!);
  });

  it('keeps a dormant warm lease passive until claimed, then renews with the normal TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const client = {
      lease: vi.fn(async () => ({ id: 'lease-renewed', revision: 2, usageCount: 1 })),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease(
      's', 'lease-warm', client as unknown as CloudSessionClient, 'owner', 20_000, false, 1, 0, false, true,
    );
    // 休眠期间完全不续租
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.lease).not.toHaveBeenCalled();
    expect(lease.claim(60_000)).toBe(true);
    // 剩余 15s：续租排在过半（7.5s 后），到点用正式 TTL 60s 续约
    await vi.advanceTimersByTimeAsync(7_499);
    expect(client.lease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.lease).toHaveBeenCalledTimes(1);
    expect(client.lease.mock.calls[0]!.slice(0, 3)).toEqual(['s', 'owner', 60_000]);
    expect(lease.leaseId).toBe('lease-renewed');
    expect(lease.isHeld()).toBe(true);
    await lease.release();
  });

  it('expires a dormant warm lease silently without network requests', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const client = { lease: vi.fn(async () => ({ id: 'x' })), release: vi.fn(async () => {}) };
    const lease = new CloudTurnLease('s', 'lease-warm', client as unknown as CloudSessionClient, 'owner', 20_000, false, 1, 0, false, true);
    await vi.advanceTimersByTimeAsync(20_001);
    expect(lease.isHeld()).toBe(false);
    expect(lease.claim(60_000)).toBe(false);
    expect(client.lease).not.toHaveBeenCalled();
  });

});

describe('CloudTurnLease renewal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renews early with a short attempt timeout so retries fit inside one TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const client = {
      lease: vi.fn(async () => ({ id: 'lease-2', revision: 2, usageCount: 1 })),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease('s', 'lease-1', client as unknown as CloudSessionClient, 'owner', 30_000, false, 1, 0);
    await vi.advanceTimersByTimeAsync(7_499);
    expect(client.lease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.lease).toHaveBeenCalledWith('s', 'owner', 30_000, { timeoutMs: 5_000, deadlineMs: 15_000 });
    expect(lease.leaseId).toBe('lease-2');
    await lease.release();
  });

  it('keeps recovering after the lease expires instead of failing the turn', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const client = {
      lease: vi.fn(async () => {
        if (Date.now() < start + 31_000)
          throw new CloudSessionError('Cloud session service POST /v1/sessions/s/lease timed out (deadline; trace=t-1)', 0, 'timeout', undefined, 't-1', ['t-1']);
        return { id: 'lease-2', revision: 3, usageCount: 2 };
      }),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease('s', 'lease-1', client as unknown as CloudSessionClient, 'owner', 30_000, false, 1, 0);
    // Every renewal attempt fails through the old expiry; the lease must stay recoverable.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(lease.isHeld()).toBe(true);
    expect(lease.failure).toBeUndefined();
    expect(lease.leaseId).toBe('lease-1');
    // The next attempt inside the grace window re-acquires the same owner's lease.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lease.leaseId).toBe('lease-2');
    expect(lease.failure).toBeUndefined();
    expect(lease.isHeld()).toBe(true);
    await lease.release();
  });

  it('fails only after the post-expiry grace window is exhausted', async () => {
    vi.useFakeTimers();
    const client = {
      lease: vi.fn(async () => {
        throw new CloudSessionError('deadline', 0, 'timeout', undefined, 't');
      }),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease('s', 'lease-1', client as unknown as CloudSessionClient, 'owner', 30_000, false, 1, 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lease.isHeld()).toBe(true);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(lease.isHeld()).toBe(false);
    expect(lease.failure).toBeInstanceOf(CloudSessionError);
    await lease.release();
  });

  it('fails immediately when another writer holds the lease', async () => {
    vi.useFakeTimers();
    const client = {
      lease: vi.fn(async () => {
        throw new CloudSessionError('active writer lease', 409, 'lease_conflict', undefined, 't');
      }),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease('s', 'lease-1', client as unknown as CloudSessionClient, 'owner', 30_000, false, 1, 0);
    await vi.advanceTimersByTimeAsync(7_500);
    expect(lease.isHeld()).toBe(false);
    expect(client.lease).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.lease).toHaveBeenCalledTimes(1);
    await lease.release();
  });

  it('gives recover() the grace budget instead of a one-second timeout after expiry', async () => {
    vi.useFakeTimers();
    let succeed = false;
    const client = {
      lease: vi.fn(async () => {
        if (!succeed) throw new CloudSessionError('deadline', 0, 'timeout', undefined, 't');
        return { id: 'lease-2', revision: 4, usageCount: 0 };
      }),
      release: vi.fn(async () => {}),
    };
    const lease = new CloudTurnLease('s', 'lease-1', client as unknown as CloudSessionClient, 'owner', 30_000, false, 1, 0);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(lease.isHeld()).toBe(true);
    succeed = true;
    await lease.recover();
    expect(client.lease).toHaveBeenLastCalledWith('s', 'owner', 30_000, { timeoutMs: 5_000, deadlineMs: 15_000 });
    expect(lease.leaseId).toBe('lease-2');
    expect(lease.isHeld()).toBe(true);
    await lease.release();
  });
});

describe('CloudSessionStore lease conflict recovery', () => {
  const conflict = (expiresAt: number, kind = 'turn') =>
    new CloudSessionError('session s is leased by someone', 409, 'lease_conflict', {
      sessionId: 's',
      lease: { kind, expiresAt },
    }, 't');

  it('waits out a lease whose holder is gone (killed process) and acquires it once it expires', async () => {
    // 模拟「桌面端强退/进程被杀后重开」：旧租约还在，但持有者不会再续租。
    const expiresAt = Date.now() + 120;
    let leases = 0;
    const client = {
      lease: vi.fn(async () => {
        leases += 1;
        if (Date.now() < expiresAt) throw conflict(expiresAt);
        return { id: 'lease-after-expiry', revision: 0, usageCount: 0 };
      }),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
    const lease = await store.acquire('s');
    expect(lease).not.toBeNull();
    expect(lease?.leaseId).toBe('lease-after-expiry');
    expect(leases).toBeGreaterThanOrEqual(2);
    await store.release(lease!);
    expect(client.release).toHaveBeenCalledWith('s', 'lease-after-expiry');
  });

  it('gives up quickly when the holder keeps renewing (another live window)', async () => {
    vi.useFakeTimers();
    try {
      let expiresAt = Date.now() + 20_000;
      let leases = 0;
      const client = {
        lease: vi.fn(async () => {
          leases += 1;
          if (leases === 1) throw conflict(expiresAt);
          // 第二次探测：持有者已经续租，expiresAt 往后走了。
          expiresAt += 15_000;
          throw conflict(expiresAt);
        }),
        release: vi.fn(async () => {}),
      };
      const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
      const pending = store.acquire('s');
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBeNull();
      expect(leases).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not wait when the conflict carries no lease expiry (older service)', async () => {
    const client = {
      lease: vi.fn(async () => {
        throw new CloudSessionError('active writer lease', 409, 'lease_conflict', undefined, 't');
      }),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
    const started = Date.now();
    await expect(store.acquire('s')).resolves.toBeNull();
    expect(client.lease).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('backs off prewarm after a conflict instead of sending a 409 per keystroke', async () => {
    vi.useFakeTimers();
    try {
      let leases = 0;
      const client = {
        lease: vi.fn(async () => {
          leases += 1;
          if (leases === 1) throw conflict(Date.now() + 10_000);
          return { id: 'warm-lease', revision: 0, usageCount: 0 };
        }),
        release: vi.fn(async () => {}),
      };
      const store = new CloudSessionStore(client as unknown as CloudSessionClient, 30_000);
      await expect(store.prewarm('s')).resolves.toBeNull();
      expect(client.lease).toHaveBeenCalledTimes(1);
      // 输入框每敲一下都会触发的预热：退避窗口内直接跳过，不发请求。
      await expect(store.prewarm('s')).resolves.toBeNull();
      await expect(store.prewarm('s')).resolves.toBeNull();
      expect(client.lease).toHaveBeenCalledTimes(1);
      // 过了退避窗口（被挡住的那把锁本来也已经过期）才重新尝试。
      await vi.advanceTimersByTimeAsync(15_001);
      const warmed = await store.prewarm('s');
      expect(warmed).not.toBeNull();
      expect(client.lease).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
