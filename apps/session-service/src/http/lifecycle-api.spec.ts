import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openUserDatabase, ObjectStore } from '../storage/index.js';
import { AccountObjects } from '../application/account-objects.js';
import { StorageRepositoryAdapter } from '../application/storage-adapter.js';
import { createSessionServer } from './server.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'session-lifecycle-'));
  const db = await openUserDatabase(root, 'user');
  const files = new AccountObjects(db.sessions, new ObjectStore(root, 'user'));
  const server = createSessionServer({ repository: new StorageRepositoryAdapter(db.sessions, files), objects: files }, { pluginData: db.pluginData });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  const base = `http://127.0.0.1:${address.port}`;
  const request = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { response, json: (await response.json()) as { data?: any; error?: any } };
  };
  return { root, db, server, request, base };
}

describe('session lifecycle and account usage API', () => {
  it('syncs only changed directory rows, including deletion, expiry, machine aliases and cursor resets', async () => {
    const f = await fixture();
    const sync = async (since = '') => (await f.request(`/v1/sessions?limit=5000&sync=1&since=${since}`)).json.data;
    try {
      await f.request('/v1/sessions', { id: 'a', metadata: { originMachineId: 'mac' } });
      await f.request('/v1/sessions', { id: 'b' });
      const initial = await sync();
      expect(initial.sessions).toHaveLength(2);
      expect(initial.version).toBeTruthy();
      const leaseId = (await f.request('/v1/sessions/a/lease', { ownerId: 'desktop' })).json.data.id;
      expect(await sync(initial.version)).toMatchObject({ delta: true, runningIds: ['a'], sessions: [], removed: [] });
      await f.request('/v1/sessions/a', { leaseId, expectedRevision: 0, title: 'new name' }, 'PATCH');
      const changed = await sync(initial.version);
      expect(changed.sessions).toMatchObject([{ id: 'a', running: true, title: 'new name' }]);
      f.db.sessions.releaseLease('a', leaseId);
      f.db.sessions.acquireLease('b', 'expired', 1, 1);
      expect(await sync(changed.version)).toMatchObject({ delta: true, sessions: [], runningIds: [] });
      f.db.machines.register({ machineId: 'mac', machineName: 'My Mac', previousIds: [] }, 'my mac');
      const reset = await sync(changed.version);
      expect(reset.delta).toBeUndefined();
      expect(reset.sessions.find((r: {id: string}) => r.id === 'a').originMachineName).toBe('My Mac');
      const second = f.db.sessions.acquireLease('b', 'writer');
      await f.request('/v1/sessions/b', { leaseId: second.id, expectedRevision: 0 }, 'DELETE');
      await f.request('/v1/sessions', { id: 'c' });
      expect(await sync(reset.version)).toMatchObject({ delta: true, sessions: [{ id: 'c' }], removed: ['b'] });
      expect((await sync('invalid')).sessions).toHaveLength(2);
      expect((await sync(reset.version.replace(/\.[^.]+\./, '.wrong.'))).delta).toBeUndefined();
      for (let i = 0; i < 513; i++) f.db.settings.putSetting('foo', { i });
      expect((await sync(reset.version)).delta).toBeUndefined();
    } finally {
      await new Promise<void>((done) => f.server.close(() => done()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('correlates requests using bounded random IDs and rejects arbitrary trace values', async () => {
    const f = await fixture();
    try {
      const trace = crypto.randomUUID();
      const request = (value: string) => fetch(`${f.base}/health`, { headers: { 'x-mica-trace': value } });
      const [accepted, replaced] = await Promise.all([request(trace), request('invalid')]);
      expect(accepted.headers.get('x-mica-trace')).toBe(trace);
      expect(replaced.headers.get('x-mica-trace')).toMatch(/^[a-f0-9-]{36}$/);
      expect(replaced.headers.get('x-mica-trace')).not.toBe(trace);
      await Promise.all([accepted.text(), replaced.text()]);
    } finally {
      await new Promise<void>((done) => f.server.close(() => done()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('persists titleSource on PATCH so a manual rename is visible to clients after reload', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'renamed' });
      const lease = (await f.request('/v1/sessions/renamed/lease', { ownerId: 'writer' })).json.data.id;
      const invalid = await f.request(
        '/v1/sessions/renamed',
        { leaseId: lease, expectedRevision: 0, title: '手动标题', titleSource: 'somebody' },
        'PATCH',
      );
      expect(invalid.response.status).toBe(422);
      const patched = await f.request(
        '/v1/sessions/renamed',
        { leaseId: lease, expectedRevision: 0, title: '手动标题', titleSource: 'manual' },
        'PATCH',
      );
      expect(patched.response.status).toBe(200);
      const detail = (await f.request('/v1/sessions/renamed')).json.data;
      expect(detail.title).toBe('手动标题');
      expect(detail.metadata).toMatchObject({ titleSource: 'manual' });
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('records creator provenance from the request and never overwrites it', async () => {
    const f = await fixture();
    const machineA = '11111111-1111-4111-8111-111111111111';
    const machineB = '22222222-2222-4222-8222-222222222222';
    try {
      const created = await fetch(`${f.base}/v1/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mica-machine-id': machineA },
        body: JSON.stringify({ id: 'provenance', title: 'provenance', metadata: {} }),
      });
      expect(created.status).toBe(201);
      const lease = (await f.request('/v1/sessions/provenance/lease', { ownerId: 'writer' })).json.data.id;
      const checkpoint = await fetch(`${f.base}/v1/sessions/provenance/checkpoint?ack=revision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mica-machine-id': machineB },
        body: JSON.stringify({
          leaseId: lease,
          expectedRevision: 0,
          keepMessages: 0,
          messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'hello' }] }],
          metadata: { model: 'm' },
          usage: [],
          plugins: {},
        }),
      });
      expect(checkpoint.status).toBe(200);
      const listed = await f.request('/v1/sessions?limit=10');
      expect(listed.json.data.sessions.find((row: any) => row.id === 'provenance')?.originMachineId)
        .toBe(machineA);

      await f.request('/v1/sessions', { id: 'legacy-provenance', metadata: {} });
      const legacyLease = (await f.request('/v1/sessions/legacy-provenance/lease', { ownerId: 'writer' })).json.data.id;
      const backfill = await fetch(`${f.base}/v1/sessions/legacy-provenance/checkpoint?ack=revision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mica-machine-id': machineB },
        body: JSON.stringify({
          leaseId: legacyLease,
          expectedRevision: 0,
          keepMessages: 0,
          messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'legacy' }] }],
          metadata: { model: 'm' },
          usage: [],
          plugins: {},
        }),
      });
      expect(backfill.status).toBe(200);
      const afterBackfill = await f.request('/v1/sessions?limit=10');
      expect(afterBackfill.json.data.sessions.find((row: any) => row.id === 'legacy-provenance')?.originMachineId)
        .toBe(machineB);
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('serves system prompts only when the lightweight meta request asks for them', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'prompt-session' });
      const lease = (await f.request('/v1/sessions/prompt-session/lease', { ownerId: 'writer' })).json.data.id;
      const checkpoint = await f.request('/v1/sessions/prompt-session/checkpoint?ack=revision', {
        leaseId: lease,
        expectedRevision: 0,
        keepMessages: 0,
        messages: [
          {
            role: 'system',
            kind: 'system_prompt',
            parts: [{ partType: 'text', inlinePayload: '<system>prompt body</system>' }],
          },
          { role: 'user', parts: [{ partType: 'text', inlinePayload: 'hello' }] },
        ],
        metadata: { model: 'm' },
        usage: [],
        plugins: {},
      });
      expect(checkpoint.response.status).toBe(200);
      const regular = await f.request('/v1/sessions/prompt-session/meta');
      expect(regular.json.data.systemPrompt).toBeUndefined();
      const prompt = await f.request('/v1/sessions/prompt-session/meta?prompt=1');
      expect(prompt.json.data.systemPrompt).toBe('<system>prompt body</system>');
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('revalidates unchanged history with an ETag without returning the body', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'etag-session' });
      const first = await fetch(`${f.base}/v1/sessions/etag-session/history`);
      expect(first.status).toBe(200);
      const etag = first.headers.get('etag');
      expect(etag).toMatch(/^"history-etag-session-0-\d+"$/);
      await first.arrayBuffer();
      const unchanged = await fetch(`${f.base}/v1/sessions/etag-session/history`, {
        headers: { 'if-none-match': etag! },
      });
      expect(unchanged.status).toBe(304);
      expect(await unchanged.text()).toBe('');
      const combined = await fetch(`${f.base}/v1/sessions/etag-session/history?meta=1`, {
        headers: { 'if-none-match': etag! },
      });
      const combinedTag = combined.headers.get('etag');
      expect(combinedTag).not.toBe(etag);
      expect((await combined.json()).data.serviceMeta).toMatchObject({ id: 'etag-session', revision: 0, usageCount: 0 });
      const same = await fetch(`${f.base}/v1/sessions/etag-session/history?meta=1`, {
        headers: { 'if-none-match': combinedTag! },
      });
      expect(same.status).toBe(304);
      f.db.sessions.recordUsage('etag-session', { idempotencyKey: 'out-of-band', inputTokens: 20 });
      const refreshed = await fetch(`${f.base}/v1/sessions/etag-session/history?meta=1`, {
        headers: { 'if-none-match': combinedTag! },
      });
      expect((await refreshed.json()).data.serviceMeta.usageCount).toBe(1);
      const wildcard = await fetch(`${f.base}/v1/sessions/etag-session/history`, {
        headers: { 'if-none-match': '*' },
      });
      expect(wildcard.status).toBe(304);
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('exposes a lightweight session diagnostic snapshot and checkpoint receipt', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'diagnostic' });
      const lease = (await f.request('/v1/sessions/diagnostic/lease', { ownerId: 'writer' })).json.data.id;
      const checkpoint = await f.request('/v1/sessions/diagnostic/checkpoint?ack=revision', {
        leaseId: lease,
        expectedRevision: 0,
        idempotencyKey: 'diagnostic-receipt',
        keepMessages: 0,
        messages: [],
        usage: [],
        plugins: {},
        release: true,
        turn: { id: 'diagnostic-turn', status: 'completed' },
      });
      expect(checkpoint.response.status).toBe(200);
      const receipt = await f.request('/v1/sessions/diagnostic/checkpoint-receipt?idempotencyKey=diagnostic-receipt');
      expect(receipt.json.data).toMatchObject({ revision: 1, createdAt: expect.any(Number) });
      const diagnostics = await f.request('/v1/sessions/diagnostic/diagnostics');
      expect(diagnostics.json.data).toMatchObject({
        session: { id: 'diagnostic', revision: 1 },
        lease: null,
        turns: [{ id: 'diagnostic-turn', status: 'completed' }],
        latestCheckpointReceipt: { idempotencyKey: 'diagnostic-receipt', revision: 1 },
      });
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('serves usage statistics without transcript messages', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', {
        id: 'usage-only',
        title: 'Usage only',
        metadata: { providerId: 'provider', model: 'model', effort: 'high' },
      });
      await f.request('/v1/sessions/usage-only/usage', {
        idempotencyKey: 'usage-only-1',
        provider: 'provider',
        model: 'model',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      });
      const usage = await f.request('/v1/sessions/usage-only/usage');
      expect(usage.response.status).toBe(200);
      expect(usage.json.data).toMatchObject({
        id: 'usage-only',
        title: 'Usage only',
        providerId: 'provider',
        model: 'model',
        usageHistory: [{ usageId: 'usage-only-1', totalTokens: 15 }],
      });
      expect(usage.json.data).not.toHaveProperty('messages');
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it('forks live normalized content and plugin/object refs without usage', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'source', title: 'source', cwd: '/work' });
      const lease = (await f.request('/v1/sessions/source/lease', { ownerId: 'writer' })).json.data.id;
      await f.request('/v1/sessions/source/append', { leaseId: lease, expectedRevision: 0, message: { id: 'm', role: 'assistant' } });
      await f.request('/v1/sessions/source/append', { leaseId: lease, expectedRevision: 1, messageId: 'm', part: { partType: 'text', inlinePayload: 'live' } });
      const uploaded = await fetch((await f.request('/health')).response.url.replace('/health', '/v1/objects'), {
        method: 'POST', body: 'object payload',
      });
      const hash = (await uploaded.json() as { data: { hash: string } }).data.hash;
      await f.request('/v1/sessions/source/append', {
        leaseId: lease, expectedRevision: 2, messageId: 'm',
        part: { partType: 'text', objectHash: hash },
      });
      await f.request('/v1/sessions/source/usage', { idempotencyKey: 'source-use', totalTokens: 9 });
      await f.request('/v1/sessions/source/plugins/p/overrides', { expectedVersion: 0, value: { enabled: true } }, 'PUT');
      const fork = await f.request('/v1/sessions/source/fork', { id: 'forked' }, 'POST');
      expect(fork.response.status).toBe(201);
      expect(fork.json.data.id).toBe('forked');
      const detail = (await f.request('/v1/sessions/forked')).json.data;
      expect(detail.messages[0].parts[0].inlinePayload).toBe('live');
      expect(detail.messages[0].parts[1].objectHash).toBe(hash);
      expect(detail.usageEvents).toEqual([]);
      expect(detail.parentSessionId).toBeNull();
      expect((await f.request('/v1/sessions/forked/plugins/p/overrides')).json.data.value).toEqual({ enabled: true });
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('forks only the tree path through fromMessageId and binds the fork under its source', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'tree-source', title: 'Tree source', cwd: '/work' });
      const lease = (await f.request('/v1/sessions/tree-source/lease', { ownerId: 'writer' })).json.data.id;
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 0, message: { id: 'u1', role: 'user' }
      });
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 1, messageId: 'u1', part: { partType: 'text', inlinePayload: 'first question' }
      });
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 2, message: { id: 'a1', role: 'assistant' }
      });
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 3, messageId: 'a1', part: { partType: 'text', inlinePayload: 'first answer' }
      });
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 4, message: { id: 'u2', role: 'user' }
      });
      await f.request('/v1/sessions/tree-source/append', {
        leaseId: lease, expectedRevision: 5, messageId: 'u2', part: { partType: 'text', inlinePayload: 'later question' }
      });
      const fork = await f.request('/v1/sessions/tree-source/fork', {
        id: 'tree-fork', fromMessageId: 'a1'
      }, 'POST');
      expect(fork.response.status).toBe(201);
      expect(fork.json.data).toMatchObject({
        id: 'tree-fork',
        title: 'Tree source (fork)',
        parentSessionId: 'tree-source',
        forkedFromSessionId: 'tree-source',
      });
      const detail = (await f.request('/v1/sessions/tree-fork')).json.data;
      expect(detail.messages.map((message: any) => message.role)).toEqual(['user', 'assistant']);
      expect(detail.messages[1].parts[0].inlinePayload).toBe('first answer');
      expect(detail.parentSessionId).toBe('tree-source');
      // 列表投影同样带 fork 标记，侧栏据此画 fork 徽标而不是 subagent。
      const listed = (await f.request('/v1/sessions')).json.data.sessions
        .find((row: any) => row.id === 'tree-fork');
      expect(listed).toMatchObject({ parentSessionId: 'tree-source', forkedFromSessionId: 'tree-source' });
      // 源会话不被改动。
      const source = (await f.request('/v1/sessions/tree-source')).json.data;
      expect(source.messages).toHaveLength(3);
      const missing = await f.request('/v1/sessions/tree-source/fork', {
        id: 'missing-fork', fromMessageId: 'nope'
      }, 'POST');
      expect(missing.response.status).toBe(404);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('falls back to fromSeq when the fork message id no longer resolves, and forks while a turn lease is held', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'seq-source', title: 'Seq source', cwd: '/work' });
      const lease = (await f.request('/v1/sessions/seq-source/lease', { ownerId: 'writer' })).json.data.id;
      let rev = 0;
      const append = async (body: unknown) => {
        const res = await f.request('/v1/sessions/seq-source/append', { leaseId: lease, expectedRevision: rev, ...(body as object) });
        rev += 1;
        return res;
      };
      await append({ message: { id: 'u1', role: 'user' } });
      await append({ messageId: 'u1', part: { partType: 'text', inlinePayload: 'first question' } });
      await append({ message: { id: 'a1', role: 'assistant' } });
      await append({ messageId: 'a1', part: { partType: 'text', inlinePayload: 'first answer' } });
      await append({ message: { id: 'u2', role: 'user' } });
      await append({ messageId: 'u2', part: { partType: 'text', inlinePayload: 'later question' } });
      // 桌面端历史行可能带着与服务端对不上的 id（本地镜像复原的行），此时序号兜底定位。
      const sequenced = await f.request('/v1/sessions/seq-source/fork', {
        id: 'seq-fork', fromMessageId: 'stale-id-from elsewhere', fromSeq: 2
      }, 'POST');
      expect(sequenced.response.status).toBe(201);
      const sequencedDetail = (await f.request('/v1/sessions/seq-fork')).json.data;
      expect(sequencedDetail.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
      expect(sequencedDetail.parentSessionId).toBe('seq-source');
      // 只带序号同样可以节点 Fork。
      const seqOnly = await f.request('/v1/sessions/seq-source/fork', { id: 'seq-only-fork', fromSeq: 2 }, 'POST');
      expect(seqOnly.response.status).toBe(201);
      // id 与序号都落空才报 404，且 details 说清缺的是哪类对象。
      const missing = await f.request('/v1/sessions/seq-source/fork', { fromMessageId: 'nope', fromSeq: 99 }, 'POST');
      expect(missing.response.status).toBe(404);
      expect(missing.json.error.details).toMatchObject({ entity: 'message' });
      // 源会话还被运行中的轮次持租时整份 Fork 照样成立（复制已落盘状态，不碰源会话）。
      const whole = await f.request('/v1/sessions/seq-source/fork', { id: 'running-fork' }, 'POST');
      expect(whole.response.status).toBe(201);
      const source = (await f.request('/v1/sessions/seq-source')).json.data;
      expect(source.messages).toHaveLength(3);
      expect(source.revision).toBe(rev);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('requires lease/revision for metadata changes, enforces acyclic parents and tombstones deletes', async () => {
    const f = await fixture();
    try {
      for (const id of ['a', 'b']) await f.request('/v1/sessions', { id });
      const lease = (await f.request('/v1/sessions/a/lease', { ownerId: 'writer' })).json.data.id;
      expect((await f.request('/v1/sessions/a', { leaseId: lease, expectedRevision: 1, title: 'x' }, 'PATCH')).response.status).toBe(409);
      expect((await f.request('/v1/sessions/a', { leaseId: lease, expectedRevision: 0, parentSessionId: 'b' }, 'PATCH')).response.status).toBe(200);
      const bLease = (await f.request('/v1/sessions/b/lease', { ownerId: 'writer' })).json.data.id;
      expect((await f.request('/v1/sessions/b', { leaseId: bLease, expectedRevision: 0, parentSessionId: 'a' }, 'PATCH')).response.status).toBe(409);
      await f.request('/v1/sessions/a/usage', { idempotencyKey: 'keep-ledger', totalTokens: 3 });
      const deleted = await f.request('/v1/sessions/a', { leaseId: lease, expectedRevision: 1 }, 'DELETE');
      expect(deleted.response.status).toBe(200);
      expect((await f.request('/v1/sessions/a')).response.status).toBe(404);
      expect((await f.request('/v1/sessions')).json.data.sessions.map((x: any) => x.id)).not.toContain('a');
      expect((await f.request('/v1/usage?sessionId=a')).json.data.usageEvents).toHaveLength(1);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('locks the execution directory after the first conversation message', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'bound', cwd: '/machine-a/project' });
      const lease = (await f.request('/v1/sessions/bound/lease', { ownerId: 'writer' })).json.data.id;
      await f.request('/v1/sessions/bound/append', {
        leaseId: lease, expectedRevision: 0,
        message: { id: 'user-1', role: 'user' },
      });
      const changed = await f.request('/v1/sessions/bound', {
        leaseId: lease, expectedRevision: 1, cwd: '/machine-b/project',
      }, 'PATCH');
      expect(changed.response.status).toBe(409);
      expect(changed.json.error?.message).toContain('execution directory');
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('records sessionless plugin/helper receipts with stable dedupe and cursor pagination', async () => {
    const f = await fixture();
    try {
      for (const key of ['p1', 'p2']) {
        const first = await f.request('/v1/usage', { idempotencyKey: key, source: 'plugin', pluginId: 'notes', model: 'm', outputTokens: 2, totalTokens: 3, cwd: '/repo' });
        expect(first.response.status).toBe(200);
        const again = await f.request('/v1/usage', { idempotencyKey: key, source: 'plugin', pluginId: 'notes', totalTokens: 99 });
        expect(again.json.data.id).toBe(first.json.data.id);
      }
      await f.request('/v1/usage', { idempotencyKey: 'h1', source: 'helper', helperId: 'compact', totalTokens: 1 });
      const page = await f.request('/v1/usage?standalone=true&limit=2');
      expect(page.json.data.usageEvents).toHaveLength(2);
      expect(page.json.data.nextCursor).not.toBeNull();
      const next = await f.request(`/v1/usage?standalone=true&limit=2&cursor=${page.json.data.nextCursor}`);
      expect(next.json.data.usageEvents).toHaveLength(1);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('keeps checkpoint parent metadata visible and forks codec metadata without billing state', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'parent' });
      await f.request('/v1/sessions', { id: 'child', metadata: { codecVersion: 4, model: 'opus', turnState: 'running', lastUsage: { totalTokens: 99 } } });
      const lease = (await f.request('/v1/sessions/child/lease', { ownerId: 'writer' })).json.data.id;
      const checkpoint = await f.request('/v1/sessions/child/checkpoint', {
        leaseId: lease, expectedRevision: 0, keepMessages: 0, messages: [],
        metadata: { codecVersion: 4, model: 'opus', parentSessionId: 'parent', turnState: 'running', lastUsage: { totalTokens: 99 } },
      });
      expect(checkpoint.response.status).toBe(200);
      expect(checkpoint.json.data.parentSessionId).toBe('parent');
      expect(checkpoint.json.data.metadata.model).toBe('opus');
      const parentLease = (await f.request('/v1/sessions/parent/lease', { ownerId: 'writer' })).json.data.id;
      const cycle = await f.request('/v1/sessions/parent', { leaseId: parentLease, expectedRevision: 0, parentSessionId: 'child' }, 'PATCH');
      expect(cycle.response.status).toBe(409);

      const fork = await f.request('/v1/sessions/child/fork', { id: 'fork' });
      expect(fork.response.status).toBe(201);
      const detail = (await f.request('/v1/sessions/fork')).json.data;
      expect(detail.parentSessionId).toBeNull();
      expect(detail.metadata).toMatchObject({ id: 'fork', codecVersion: 4, model: 'opus', parentSessionId: null });
      expect(detail.metadata.turnState).toBe('completed');
      expect(detail.metadata.lastUsage).toBeUndefined();
      expect(detail.usageEvents).toEqual([]);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  /**
   * 侧栏的呼吸灯只信「有人正持着租约」：快照里的 turnState 在宿主崩溃后会一直停在
   * running，按它画就等于让一条已经没人在写的会话永远闪下去。列表因此只报 true，
   * 并且租约一释放就回到没有这个字段。
   */
  it('marks only leased sessions as running in the session list', async () => {
    const f = await fixture();
    try {
      for (const id of ['busy', 'idle']) {
        await f.request('/v1/sessions', { id, metadata: { turnState: 'running' } });
      }
      const listIds = async () => {
        const rows = (await f.request('/v1/sessions')).json.data.sessions as any[];
        return new Map(rows.map((row) => [row.id, row]));
      };
      expect((await listIds()).get('busy').running).toBeUndefined();

      const lease = (await f.request('/v1/sessions/busy/lease', { ownerId: 'writer' })).json.data.id;
      const leased = await listIds();
      expect(leased.get('busy').running).toBe(true);
      const running = (await f.request('/v1/sessions/running')).json.data;
      expect(running.sessionIds).toEqual(['busy']);
      expect(running.sessions).toEqual([
        {
          id: 'busy',
          title: null,
          cwd: null,
          updatedAt: expect.any(Number),
        },
      ]);
      // turnState 说 running 但没人持租约的那一条不算在跑。
      expect(leased.get('idle').running).toBeUndefined();

      // 预热（休眠）租约不是一轮在跑：聚焦输入框会签下它，但模型没在动，
      // 侧栏不能因此点亮呼吸灯，增量同步的 runningIds 也不能带上它。
      const warm = (await f.request('/v1/sessions/idle/lease', { ownerId: 'prewarm', ttlMs: 20000, warm: true })).json.data.id;
      expect(warm).toBeTruthy();
      expect((await listIds()).get('idle').running).toBeUndefined();
      expect((await f.request('/v1/sessions/running')).json.data.sessionIds).toEqual(['busy']);
      const baseVersion = (await f.request('/v1/sessions?limit=5000&sync=1&since=')).json.data.version;
      expect((await f.request(`/v1/sessions?limit=5000&sync=1&since=${baseVersion}`)).json.data.runningIds).toEqual(['busy']);

      await f.request('/v1/sessions/busy/lease', { leaseId: lease, action: 'release' });
      expect((await listIds()).get('busy').running).toBeUndefined();
      expect((await f.request('/v1/sessions/running')).json.data.sessionIds).toEqual([]);
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it('rejects a lease that requests warm and idle modes together', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', { id: 'mixed-lease' });
      const response = await f.request('/v1/sessions/mixed-lease/lease', {
        ownerId: 'writer',
        warm: true,
        idle: true,
      });
      expect(response.response.status).toBe(422);
      expect(response.json.error?.code).toBe('invalid_request');
    } finally {
      await new Promise<void>((resolve) => f.server.close(() => resolve()));
      f.db.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  /**
   * 侧栏那一行的「在等你选」形态由 awaitingInput 元数据 + 这一轮还在跑（正式租约）共同
   * 决定：只有预热租约、或者已经不在跑的残留标记，都不能把那一行点成 awaiting。
   */
  it('projects awaiting only for a live turn holding a real lease', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', {
        id: 'asked',
        metadata: { turnState: 'running', awaitingInput: '先做哪个入口？' },
      });
      const listRow = async () =>
        ((await f.request('/v1/sessions')).json.data.sessions as any[]).find((row) => row.id === 'asked');
      expect((await listRow()).awaiting).toBeUndefined();
      expect((await listRow()).running).toBeUndefined();

      const lease = (await f.request('/v1/sessions/asked/lease', { ownerId: 'writer' })).json.data.id;
      expect(await listRow()).toMatchObject({ running: true, awaiting: true });
      const running = (await f.request('/v1/sessions/running')).json.data;
      expect(running).toMatchObject({
        sessionIds: ['asked'],
        sessions: [expect.objectContaining({ id: 'asked', awaiting: true })],
      });
      const baseVersion = (await f.request('/v1/sessions?limit=5000&sync=1&since=')).json.data.version;
      const delta = (await f.request(`/v1/sessions?limit=5000&sync=1&since=${baseVersion}`)).json.data;
      expect(delta).toMatchObject({ delta: true, runningIds: ['asked'], awaitingIds: ['asked'] });

      await f.request('/v1/sessions/asked/lease', { leaseId: lease, action: 'release' });
      expect((await listRow()).awaiting).toBeUndefined();
      expect((await listRow()).running).toBeUndefined();
      const after = (await f.request('/v1/sessions/running')).json.data;
      expect(after).toMatchObject({ sessionIds: [], sessions: [] });
      expect((await f.request(`/v1/sessions?limit=5000&sync=1&since=${delta.version}`)).json.data)
        .toMatchObject({ runningIds: [], awaitingIds: [] });
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  /**
   * 轮次结束之后的维护写入（迟到的 notice 落盘、记账、UI 动作后的保存、改名）拿的是
   * 安静租约（owner 带 `idle:` 前缀）：它仍是排他的写锁，但说话的不是「这一轮在跑」，
   * 列表的 running / awaiting、/v1/sessions/running 与增量 runningIds 都不算它；
   * checkpoint 也不会像预热租约那样把它升成正式租约。
   */
  it('keeps idle (non-turn) leases exclusive but out of the running projection', async () => {
    const f = await fixture();
    try {
      await f.request('/v1/sessions', {
        id: 'settled',
        metadata: { turnState: 'running', awaitingInput: '选一个' },
      });
      const listRow = async () =>
        ((await f.request('/v1/sessions')).json.data.sessions as any[]).find((row) => row.id === 'settled');
      const idle = (await f.request('/v1/sessions/settled/lease', { ownerId: 'maint', idle: true })).json.data.id;
      expect(idle).toBeTruthy();
      // 安静租约是真正的写锁：别人拿不到。
      const conflict = await f.request('/v1/sessions/settled/lease', { ownerId: 'other' });
      expect(conflict.response.status).toBe(409);
      // 409 的 details 带上持有者类型和到期时刻：客户端据此判断是等旧租约过期后重试
      // （死进程留下的锁）还是直接提示另一个窗口在运行；日志也靠它排障。
      expect(conflict.json.error.code).toBe('lease_conflict');
      expect(conflict.json.error.details).toEqual({
        sessionId: 'settled',
        lease: { kind: 'idle', expiresAt: expect.any(Number) },
      });
      // 但不算「在跑」，也不算「在等你选」。
      expect((await listRow()).running).toBeUndefined();
      expect((await listRow()).awaiting).toBeUndefined();
      expect((await f.request('/v1/sessions/running')).json.data).toMatchObject({ sessionIds: [], sessions: [] });
      const baseVersion = (await f.request('/v1/sessions?limit=5000&sync=1&since=')).json.data.version;
      expect((await f.request(`/v1/sessions?limit=5000&sync=1&since=${baseVersion}`)).json.data)
        .toMatchObject({ delta: true, runningIds: [], awaitingIds: [] });
      // 维护写入的 checkpoint 不会把 `idle:` 前缀摘掉。
      const checkpoint = await f.request('/v1/sessions/settled/checkpoint', {
        leaseId: idle, expectedRevision: 0, keepMessages: 0, messages: [],
      });
      expect(checkpoint.response.status).toBe(200);
      expect((await listRow()).running).toBeUndefined();
      expect((await f.request('/v1/sessions/running')).json.data.sessionIds).toEqual([]);
      await f.request('/v1/sessions/settled/lease', { leaseId: idle, action: 'release' });
      const next = await f.request('/v1/sessions/settled/lease', { ownerId: 'other' });
      expect(next.response.status).toBe(200);
      expect(await listRow()).toMatchObject({ running: true, awaiting: true });
      const turnConflict = await f.request('/v1/sessions/settled/lease', { ownerId: 'third' });
      expect(turnConflict.response.status).toBe(409);
      expect(turnConflict.json.error.details).toMatchObject({
        sessionId: 'settled',
        lease: { kind: 'turn' },
      });
      expect(turnConflict.json.error.details.lease.expiresAt).toBeGreaterThan(Date.now());
    } finally { await new Promise<void>((r) => f.server.close(() => r())); f.db.close(); await rm(f.root, { recursive: true, force: true }); }
  });
});
