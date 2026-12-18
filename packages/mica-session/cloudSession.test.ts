import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PI_MESSAGE_FORMAT } from '@packages/mica-common/messageFormat.js';
import { CloudSessionClient, CloudSessionError, CloudSessionStore, CloudTurnLease } from './cloudSession.js';
import { obfuscateMicaWire, MICA_WIRE_HEADER, MICA_WIRE_VERSION } from '@packages/mica-common/wireObfuscation.js';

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
  const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body));
  return JSON.parse(new TextDecoder().decode(obfuscateMicaWire(bytes))) as { machineId: string; machineName: string };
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

  it('falls back to the full detail when the service has no history route', async () => {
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
      history: vi.fn(async () => {
        throw new CloudSessionError('云会话服务未实现该接口', 404, 'not_found');
      }),
      detail: vi.fn(async () => ({ session: { id: 's', revision: 1 }, metadata, messages: [] })),
      get: vi.fn(),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const session = await store.readForList('s');
    expect(session?.id).toBe('s');
    expect(client.detail).toHaveBeenCalledTimes(1);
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
    expect(transport).toHaveBeenCalledTimes(2);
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
