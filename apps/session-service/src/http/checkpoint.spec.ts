import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AccountObjects } from '../application/account-objects.js';
import { StorageRepositoryAdapter } from '../application/storage-adapter.js';
import { createSessionServer } from './server.js';
import { openUserDatabase, ObjectStore } from '../storage/index.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((fn) => fn())); });

describe('HTTP checkpoint contract', () => {
  it('writes detail atomically and exposes metadata, usage and plugins', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-checkpoint-http-'));
    const database = await openUserDatabase(root, 'u');
    const objects = new AccountObjects(database.sessions, new ObjectStore(root, 'u'));
    const server = createSessionServer({ repository: new StorageRepositoryAdapter(database.sessions, objects), objects }, { pluginData: database.pluginData });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server did not bind');
    const base = `http://127.0.0.1:${address.port}`;
    cleanup.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      database.close();
      await rm(root, { recursive: true, force: true });
    });
    const checkpoint = '/v1/sessions/s/checkpoint';
    const send = (path: string, value: unknown) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    });
    const post = async (path: string, value: unknown) => {
      const response = await send(path, value);
      const json = await response.json() as { data?: any; error?: any };
      if (!response.ok) throw new Error(JSON.stringify(json));
      return json.data;
    };
    await post('/v1/sessions', { id: 's' });
    const lease = await post('/v1/sessions/s/lease', { ownerId: 'client' });
    const body = { leaseId: lease.id, expectedRevision: 0, idempotencyKey: 'checkpoint-1', keepMessages: 0,
      messages: [{ role: 'assistant', kind: 'provider', metadata: { source: 'test' }, parts: [{ partType: 'text', inlinePayload: 'hello' }] }],
      metadata: { codecVersion: 1, title: 'Cloud' },
      usage: [{
        idempotencyKey: 'usage-1',
        source: 'plugin',
        pluginId: 'notes',
        taskId: 'task-1',
        outputTokens: 6,
        totalTokens: 9,
        firstTokenMs: 2,
        responseWaitMs: 3,
        generationDurationMs: 4,
        generationOutputTokens: 5,
        metadata: {
          usageId: 'usage-1',
          piUsage: { input: 4, output: 5, totalTokens: 9 },
          task: { taskId: 'task-1', origin: 'plugin', pluginId: 'notes' },
        },
      }],
      plugins: { state: { notes: { active: true } }, overrides: { settings: { compact: true } } }, turn: { id: 'turn-1', status: 'completed' } };
    const invalidTurn = await send(checkpoint, { ...body, turn: { id: 'turn-1' } });
    expect(invalidTurn.status).toBe(422);
    expect((await invalidTurn.json()).error.message).toBe('turn.status is required');
    const result = await post(checkpoint, body);
    expect(result.revision).toBe(1);
    expect(result.messages).toHaveLength(1);
    expect(result.metadata.title).toBe('Cloud');
    expect(result.session.title).toBe('Cloud');
    expect(result.plugins.state.notes.active).toBe(true);
    expect(result.usageEvents).toHaveLength(1);
    expect(result.usageEvents[0]).toMatchObject({
      source: 'plugin',
      pluginId: 'notes',
      taskId: 'task-1',
      firstTokenMs: 2,
      responseWaitMs: 3,
      generationDurationMs: 4,
      generationOutputTokens: 5,
      metadata: {
        usageId: 'usage-1',
        task: { taskId: 'task-1', origin: 'plugin', pluginId: 'notes' },
      },
    });
    const plugin = await (await fetch(base + '/v1/sessions/s/plugins/notes/state')).json() as { data: any };
    expect(plugin.data.value).toEqual({ active: true });
    expect(plugin.data.version).toBe(1);
    const replay = await post(checkpoint, body);
    expect(replay).toEqual(result);
    const ack = await post(`${checkpoint}?ack=revision`, { ...body, idempotencyKey: 'checkpoint-ack-1', expectedRevision: 1 });
    expect(ack).toEqual({ revision: 2 });
    const headMarker = 'objectheadneedle';
    const tailMarker = 'objecttailneedle';
    const large = await post(`${checkpoint}?ack=revision`, {
      leaseId: lease.id,
      expectedRevision: 2,
      idempotencyKey: 'checkpoint-object-preview-1',
      keepMessages: 0,
      messages: [{
        role: 'tool',
        parts: [{
          partType: 'tool_result',
          inlinePayload: `${headMarker} ${'x'.repeat(70_000)} ${tailMarker}`,
        }],
      }],
    });
    expect(large.revision).toBe(3);
    const stored = database.sessions.getSessionContents('s').messages[0]?.parts[0];
    expect(stored?.objectHash).toMatch(/^[0-9a-f]{64}$/);
    database.drainSearchIndex();
    expect((await database.sessions.searchContents(headMarker, 10)).hits).toHaveLength(1);
    expect((await database.sessions.searchContents(tailMarker, 10)).hits).toHaveLength(1);
    const detail = await (await fetch(base + '/v1/sessions/s')).json() as { data: any };
    expect(detail.data.metadata.codecVersion).toBe(1);
    expect(detail.data.plugins.overrides.settings.compact).toBe(true);
    const usage = await (await fetch(base + '/v1/usage?sessionId=s')).json();
    expect(usage.data.usageEvents).toEqual(result.usageEvents);
  });
});
  it('keeps stored metadata when metadata is omitted or turnTimings are kept, even with a machine header', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-checkpoint-http-'));
    const database = await openUserDatabase(root, 'u');
    const objects = new AccountObjects(database.sessions, new ObjectStore(root, 'u'));
    const server = createSessionServer({ repository: new StorageRepositoryAdapter(database.sessions, objects), objects }, { pluginData: database.pluginData });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('server did not bind');
    const base = `http://127.0.0.1:${address.port}`;
    cleanup.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      database.close();
      await rm(root, { recursive: true, force: true });
    });
    const machine = { 'x-mica-machine-id': '22222222-2222-4222-8222-222222222222' };
    const post = async (path: string, value: unknown) => {
      const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...machine }, body: JSON.stringify(value) });
      const json = await response.json() as { data?: any; error?: any };
      if (!response.ok) throw new Error(JSON.stringify(json));
      return json.data;
    };
    const meta = {
      codecVersion: 1, messageFormat: 'pi-ai-v1', title: 'T', providerId: 'p', model: 'm',
      protocol: 'openai_responses', effort: 'high', role: 'default', extra: 'kept',
      turnTimings: [{ startedAt: 1, endedAt: 2, outcome: 'completed', segments: [] }],
    };
    await post('/v1/sessions', { id: 's', metadata: meta });
    const lease = await post('/v1/sessions/s/lease', { ownerId: 'client' });
    const first = await post('/v1/sessions/s/checkpoint', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0,
      messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'hi' }] }],
      metadata: meta,
    });
    expect(first.metadata.extra).toBe('kept');
    // 1) metadata 整个缺席（按摘要省略）——机器头不能让服务端凭空写 {originMachineId}
    const omitted = await post('/v1/sessions/s/checkpoint', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 1, messages: [],
    });
    expect(omitted.metadata.extra).toBe('kept');
    expect(omitted.metadata.messageFormat).toBe('pi-ai-v1');
    expect(omitted.metadata.turnTimings).toHaveLength(1);
    // 2) metadata 不带 turnTimings + keepTurnTimings（机器头同时存在）
    const { turnTimings: _drop, ...rest } = meta;
    const kept = await post('/v1/sessions/s/checkpoint', {
      leaseId: lease.id, expectedRevision: 2, keepMessages: 1, messages: [],
      metadata: { ...rest, title: 'T2' }, keepTurnTimings: true,
    });
    expect(kept.metadata.title).toBe('T2');
    expect(kept.metadata.messageFormat).toBe('pi-ai-v1');
    expect(kept.metadata.turnTimings).toHaveLength(1);
  });
