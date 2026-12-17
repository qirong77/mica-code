import { afterEach, describe, expect, it } from 'vitest';
import { createSessionServer } from './server.js';
import type { ObjectStore, SessionRecord, SessionRepository, StoredObject } from '../application/ports.js';

async function sqliteOnly(): Promise<never> {
  throw new Error('Checkpoint and lifecycle are tested against SQLite, not this HTTP test double');
}

class FakeRepository implements SessionRepository {
  private readonly sessions = new Map<string, SessionRecord>();
  private revision = 0;
  calls: string[] = [];

  async createSession(input: Record<string, unknown>): Promise<SessionRecord> {
    const id = String(input.id ?? `session-${this.sessions.size + 1}`);
    const record: SessionRecord = {
      id,
      title: (input.title as string | undefined) ?? null,
      revision: 0,
      contentRevision: 0,
    };
    this.sessions.set(id, record);
    return record;
  }

  async listSessions(): Promise<SessionRecord[]> {
    return [...this.sessions.values()];
  }
  async statsOverview(range?: { from?: string; to?: string }): Promise<unknown> {
    this.calls.push(`stats:${JSON.stringify(range)}`);
    return { sessions: [{ id: 'one', requests: 2, days: [] }], scannedAt: 1 };
  }
  async sessionMeta(id: string): Promise<Record<string, unknown>> {
    return { id, model: 'test-model', contextUsage: null };
  }
  async sessionHistory(id: string): Promise<Record<string, unknown>> {
    return { id, messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'hello' }] }] };
  }
  async getSession(id: string): Promise<SessionRecord | null> {
    return this.sessions.get(id) ?? null;
  }
  async acquireLease(input: Record<string, unknown>): Promise<unknown> {
    this.calls.push(`lease:${String(input.sessionId)}`);
    return { leaseId: 'lease-1' };
  }
  async appendTurn(input: Record<string, unknown>): Promise<unknown> {
    this.calls.push(`turn:${String(input.sessionId)}`);
    return { turnId: 'turn-1' };
  }
  async append(input: Record<string, unknown>): Promise<unknown> {
    this.mutate(input, 'append');
    return { revision: this.revision };
  }
  async recordUsage(input: Record<string, unknown>): Promise<unknown> {
    this.calls.push(`usage:${String(input.sessionId)}`);
    return { recorded: true };
  }
  async compact(input: Record<string, unknown>): Promise<unknown> {
    this.mutate(input, 'compact');
    return { compacted: true, revision: this.revision };
  }
  checkpoint = sqliteOnly;
  forkSession = sqliteOnly;
  patchSession = sqliteOnly;
  deleteSession = sqliteOnly;
  recordAccountUsage = sqliteOnly;
  listAccountUsage = sqliteOnly;

  async listChanges(): Promise<unknown> {
    return { changes: [], nextCursor: null };
  }

  private mutate(input: Record<string, unknown>, operation: string): void {
    this.calls.push(`${operation}:${String(input.sessionId)}`);
    if (input.expectedRevision !== undefined && input.expectedRevision !== this.revision) {
      const error = new Error('revision conflict') as Error & { code: string; expected: number; actual: number };
      error.code = 'REVISION_CONFLICT';
      error.expected = Number(input.expectedRevision);
      error.actual = this.revision;
      throw error;
    }
    this.revision += 1;
  }
}

class FakeObjects implements ObjectStore {
  private readonly values = new Map<string, Uint8Array>();
  async put(data: Uint8Array, metadata?: { mimeType?: string }): Promise<StoredObject> {
    const hash = 'a'.repeat(64);
    this.values.set(hash, data);
    return { hash, size: data.byteLength, mimeType: metadata?.mimeType };
  }
  async get(hash: string): Promise<{ data: Uint8Array; mimeType?: string } | null> {
    const value = this.values.get(hash);
    return value ? { data: value, mimeType: 'text/plain' } : null;
  }
}

const servers: ReturnType<typeof createSessionServer>[] = [];
afterEach(async () => {
  delete process.env.MICA_SERVICE_VERSION;
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function client(
  token = '',
  repository = new FakeRepository(),
  maxBodyBytes?: number,
): Promise<{ request(path: string, init?: RequestInit): Promise<Response> }> {
  const server = createSessionServer({ repository, objects: new FakeObjects() }, { token, maxBodyBytes });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { request: (path, init) => fetch(`http://127.0.0.1:${address.port}${path}`, init) };
}

describe('session service HTTP API', () => {
  it('serves settings GET and PUT and rejects invalid keys', async () => {
    let revision = 0;
    let value: unknown = null;
    const settings = {
      getSetting: (key: string) => ({ key, revision, value, updatedAt: revision ? 1 : 0 }),
      putSetting: (key: string, next: unknown) => ({ key, revision: ++revision, value: (value = next), updatedAt: 1 }),
    };
    const server = createSessionServer({ repository: new FakeRepository(), objects: new FakeObjects() }, { settings });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('server did not bind');
    const base = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${base}/v1/settings/config`)).status).toBe(200);
    const put = await fetch(`${base}/v1/settings/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: { enabled: true } }) });
    expect(put.status).toBe(200); expect((await put.json()).data.revision).toBe(1);
    expect((await fetch(`${base}/v1/settings/Bad`)).status).toBe(422);
  });

  it('serves health and session create/list/get', async () => {
    process.env.MICA_SERVICE_VERSION = 'server-build-42';
    const api = await client();
    const health = await api.request('/health', {
      headers: { 'x-mica-client-version': 'client-build-7' },
    });
    expect(health.status).toBe(200);
    expect(health.headers.get('x-mica-server-version')).toBe('server-build-42');
    expect(await health.json()).toMatchObject({
      ok: true,
      status: 'ok',
      version: 'server-build-42',
    });
    const created = await api.request('/v1/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'one', title: 'Hello' }),
    });
    expect(created.status).toBe(201);
    expect((await created.json()).data.id).toBe('one');
    expect((await api.request('/v1/sessions')).status).toBe(200);
    expect((await api.request('/v1/sessions/one')).status).toBe(200);
    const meta = await api.request('/v1/sessions/one/meta');
    expect(meta.status).toBe(200);
    expect((await meta.json()).data).toMatchObject({ id: 'one', model: 'test-model' });
    const history = await api.request('/v1/sessions/one/history');
    expect(history.status).toBe(200);
    expect((await history.json()).data).toMatchObject({ id: 'one', messages: [{ role: 'user' }] });
  });

  it('serves the compact account stats projection', async () => {
    const api = await client();
    const response = await api.request('/v1/stats?from=2026-01-01&to=2026-01-07');
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({
      sessions: [{ id: 'one', requests: 2, days: [] }],
      scannedAt: 1,
    });
    expect((await api.request('/v1/stats?from=2026-02-30')).status).toBe(422);
    expect((await api.request('/v1/stats?from=2026-02-02&to=2026-02-01')).status).toBe(422);
  });

  it('routes append, usage and compact and transmits revision headers', async () => {
    const repository = new FakeRepository();
    const server = createSessionServer({ repository, objects: new FakeObjects() });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server did not bind');
    const base = `http://127.0.0.1:${address.port}`;
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-expected-revision': '0' },
      body: '{}',
    };
    expect((await fetch(`${base}/v1/sessions/one/append`, init)).status).toBe(200);
    expect((await fetch(`${base}/v1/sessions/one/usage`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect(
      (
        await fetch(`${base}/v1/sessions/one/compact`, {
          ...init,
          headers: { 'content-type': 'application/json', 'x-expected-revision': '1' },
        })
      ).status,
    ).toBe(200);
    expect(repository.calls).toEqual(expect.arrayContaining(['append:one', 'usage:one', 'compact:one']));
  });

  it('returns conflict envelope and supports object upload/read', async () => {
    const api = await client();
    const conflict = await api.request('/v1/sessions/one/append', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 5 }),
    });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe('conflict');
    const uploaded = await api.request('/v1/objects', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(uploaded.status).toBe(201);
    const hash = (await uploaded.json()).data.hash;
    const read = await api.request(`/v1/objects/${hash}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('hello');
  });

  it('reports invalid JSON, body limits, missing resources and masked internal errors', async () => {
    const repo = new FakeRepository();
    const api = await client('', repo, 8);
    expect((await api.request('/v1/sessions/missing')).status).toBe(404);
    const malformed = await api.request('/v1/sessions', { method: 'POST', body: '[' });
    expect(malformed.status).toBe(422);
    const large = await api.request('/v1/sessions', { method: 'POST', body: '123456789' });
    expect(large.status).toBe(422);
    expect((await large.json()).error.code).toBe('payload_too_large');
    repo.listSessions = async () => {
      throw new Error('private backend detail');
    };
    const internal = await api.request('/v1/sessions');
    expect(internal.status).toBe(500);
    const internalBody = await internal.json();
    expect(internalBody.ok).toBe(false);
    expect(internalBody.error.code).toBe('internal_error');
    expect(internalBody.error.message).toBe('Internal server error');
    expect(internalBody.error.trace).toBe(internal.headers.get('x-mica-trace'));
  });

  it('enforces optional token', async () => {
    const api = await client('secret-value');
    expect((await api.request('/v1/sessions')).status).toBe(401);
    expect((await api.request('/v1/sessions', { headers: { authorization: 'Bearer secret-value' } })).status).toBe(200);
    expect((await api.request('/v1/sessions', { headers: { 'x-session-service-token': 'secret-value' } })).status).toBe(
      200,
    );
  });
});
