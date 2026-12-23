import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CheckpointConflictError,
  InvalidCheckpointError,
  LeaseConflictError,
  LeaseRequiredError,
  RevisionConflictError,
  openUserDatabase,
  type CheckpointInput,
  type SessionDatabase,
} from './index.js';

const roots: string[] = [];
const databases: SessionDatabase[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mica-checkpoint-'));
  roots.push(root);
  const db = await openUserDatabase(root, 'user-1');
  databases.push(db);
  const session = db.sessions.createSession({ id: 's' });
  const lease = db.sessions.acquireLease(session.id, 'writer');
  return { db, lease };
}

describe('atomic session checkpoints', () => {
  it('appends a suffix once, keeps usage without a turn, and replays idempotently', async () => {
    const { db, lease } = await fixture();
    const input = {
      leaseId: lease.id, expectedRevision: 0, idempotencyKey: 'cp-1', keepMessages: 0,
      messages: [
        { role: 'user', parts: [{ partType: 'json', inlinePayload: '{"a":1}' }] },
        { role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'answer' }] },
      ],
      metadata: { codecVersion: 1 },
      usage: [{ idempotencyKey: 'usage-1', turnId: 'not-created', totalTokens: 12 }],
      plugins: { state: { notes: { open: true } }, overrides: { example: { theme: 'dark' } } },
    };
    const first = db.sessions.checkpointSession('s', input, 'request-hash');
    expect(first.session.contentRevision).toBe(1);
    expect(first.messages).toHaveLength(2);
    expect(first.usageEvents[0]?.turnId).toBe('not-created');
    expect(first.plugins).toEqual({ state: { notes: { open: true } }, overrides: { example: { theme: 'dark' } } });
    const changes = db.sessions.listChanges().length;
    const replay = db.sessions.checkpointSession('s', input, 'request-hash');
    expect(replay).toEqual(first);
    expect(db.sessions.checkpointPreflight('s', input, 'request-hash')).toEqual(first);
    expect(() => db.sessions.checkpointSession('s', input, 'different-hash')).toThrow(CheckpointConflictError);
    expect(db.sessions.listChanges()).toHaveLength(changes);
    expect(db.sessions.listUsage('s')).toHaveLength(1);
    expect((await db.pluginData.get('s', 'notes', 'state')).version).toBe(1);
  });

  it('replaces only the suffix and retires replaced object references atomically', async () => {
    const { db, lease } = await fixture();
    const hash = 'a'.repeat(64);
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0,
      messages: [
        { role: 'user', parts: [{ partType: 'text', inlinePayload: 'prefix' }] },
        { role: 'assistant', parts: [{ partType: 'attachment', objectHash: hash, byteSize: 4 }] },
      ],
    }, '');
    expect(db.sessions.listObjectDeleteCandidates()).toHaveLength(0);
    const replacement = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 1,
      messages: [{ role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'new' }] }],
    }, '');
    expect(replacement.messages).toHaveLength(2);
    expect(replacement.messages[0]).toEqual(first.messages[0]);
    expect(replacement.messages[1]?.id).not.toBe(first.messages[1]?.id);
    expect(replacement.messages[1]?.parts[0]?.inlinePayload).toBe('new');
    expect(db.sessions.listObjectDeleteCandidates()[0]?.objectHash).toBe(hash);
    expect(() => db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 2, keepMessages: 3, messages: [],
    }, '')).toThrow(InvalidCheckpointError);
    expect(db.sessions.getSessionContents('s')).toEqual(replacement);
  });

  it('retains an identical full history instead of rewriting every message and FTS row', async () => {
    const { db, lease } = await fixture();
    const messages = [
      { role: 'user', parts: [{ partType: 'text', inlinePayload: 'same question' }] },
      { role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'same answer' }] },
    ];
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id,
      expectedRevision: 0,
      keepMessages: 0,
      messages,
    }, '');
    const ids = first.messages.map((message) => message.id);
    const second = db.sessions.checkpointSession('s', {
      leaseId: lease.id,
      expectedRevision: 1,
      keepMessages: 0,
      messages,
      metadata: { title: 'metadata-only change' },
    }, '');

    expect(second.session.contentRevision).toBe(2);
    expect(second.messages.map((message) => message.id)).toEqual(ids);
    expect(second.messages.map((message) => message.parts[0]?.id)).toEqual(
      first.messages.map((message) => message.parts[0]?.id),
    );
    expect(second.session.metadata.title).toBe('metadata-only change');
  });

  it('merges metadata while keeping stored turnTimings when keepTurnTimings is set', async () => {
    const { db, lease } = await fixture();
    const timings = [{ rate: 'w', round: 1 }];
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [],
      metadata: { title: 'first', turnTimings: timings },
    }, '');
    expect(first.session.metadata.turnTimings).toEqual(timings);
    const second = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, messages: [],
      metadata: { title: 'second' },
      keepTurnTimings: true,
    }, '');
    expect(second.session.metadata.title).toBe('second');
    expect(second.session.metadata.turnTimings).toEqual(timings);
  });

  it('releases the lease in the same transaction when checkpoint carries release, and replays without a lease', async () => {
    const { db, lease } = await fixture();
    const input: CheckpointInput = {
      leaseId: lease.id,
      expectedRevision: 0,
      keepMessages: 0,
      messages: [],
      idempotencyKey: 'final-checkpoint',
      release: true,
    };
    expect(db.sessions.checkpointSession('s', input, 'final-hash').session.contentRevision).toBe(1);
    // 租约已随事务释放：不带 release 的后续写入拿不到租约
    expect(() =>
      db.sessions.checkpointSession('s', { ...input, idempotencyKey: 'afterwards' }, 'afterwards-hash'),
    ).toThrow(LeaseRequiredError);
    // 带 release 的幂等重放（丢了 ACK）不要求租约，直接回同一个 revision
    expect(db.sessions.checkpointPreflight('s', input, 'final-hash', true)).toBe(1);
    expect(db.sessions.checkpointSession('s', input, 'final-hash', true)).toBe(1);
    // 别的 writer 可以马上拿到新租约
    expect(db.sessions.acquireLease('s', 'next-writer').id).not.toBe(lease.id);
  });

  it('lets a real writer take over a warm lease, and upgrades the warm owner after its first checkpoint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-checkpoint-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user-1');
    databases.push(db);
    db.sessions.createSession({ id: 'warm-s' });
    const warm = db.sessions.acquireLease('warm-s', 'warm-client', 20_000, undefined, true);
    // 别的 writer 可以直接接管休眠预热租约，且 token 换新（旧 token 作废）
    const takeover = db.sessions.acquireLease('warm-s', 'other-writer');
    expect(takeover.id).not.toBe(warm.id);
    expect(() => db.sessions.requireLease('warm-s', warm.id)).toThrow(LeaseRequiredError);
    db.sessions.releaseLease('warm-s', takeover.id);
    // 预热租约自己开始写（第一笔 checkpoint）后摘掉 warm 标记，别的 writer 抢不走
    const warm2 = db.sessions.acquireLease('warm-s', 'warm-client-2', 20_000, undefined, true);
    db.sessions.checkpointSession(
      'warm-s',
      { leaseId: warm2.id, expectedRevision: 0, keepMessages: 0, messages: [] },
      'warm-hash',
    );
    expect(() => db.sessions.acquireLease('warm-s', 'another-writer')).toThrow(LeaseConflictError);
  });

  it('rewrites only the changed middle and leaves an identical tail in place', async () => {
    const { db, lease } = await fixture();
    const history = ['first', 'second', 'third', 'fourth'].map((text) => ({
      role: 'user',
      parts: [{ partType: 'text', inlinePayload: text }],
    }));
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: history,
    }, '');
    const ids = first.messages.map((message) => message.id);
    const partIds = first.messages.map((message) => message.parts[0]?.id);

    // 整段重发，但只有第二条变了：尾部第三、四条应原地保留（id 与 part id 都不变）。
    const middleChanged = history.map((message, index) =>
      index === 1 ? { ...message, parts: [{ partType: 'text', inlinePayload: 'second-prime' }] } : message,
    );
    const second = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, messages: middleChanged,
    }, '');

    expect(second.messages.map((message) => message.parts[0]?.inlinePayload)).toEqual([
      'first', 'second-prime', 'third', 'fourth',
    ]);
    expect(second.messages[0]?.id).toBe(ids[0]);
    expect(second.messages[1]?.id).not.toBe(ids[1]);
    expect(second.messages[2]?.id).toBe(ids[2]);
    expect(second.messages[3]?.id).toBe(ids[3]);
    expect(second.messages[2]?.parts[0]?.id).toBe(partIds[2]);
    expect(second.messages[3]?.parts[0]?.id).toBe(partIds[3]);
    expect(second.messages.map((message) => message.seq)).toEqual([1, 2, 3, 4]);
  });

  it('falls back to rewriting the tail when the new middle is longer than the old one', async () => {
    const { db, lease } = await fixture();
    const message = (text: string) => ({ role: 'user' as const, parts: [{ partType: 'text' as const, inlinePayload: text }] });
    db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [message('a'), message('b'), message('c')],
    }, '');
    const grown = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0,
      messages: [message('a'), message('b'), message('x'), message('y'), message('c')],
    }, '');
    expect(grown.messages.map((row) => row.parts[0]?.inlinePayload)).toEqual(['a', 'b', 'x', 'y', 'c']);
    expect(grown.messages.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps the stored origin machine and applies metadata.updatedAt in the single session update', async () => {
    const { db, lease } = await fixture();
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0,
      messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'question' }] }],
      metadata: { title: 'T1', cwd: '/work/a', originMachineId: 'machine-1', updatedAt: '2026-12-01T10:00:00.000Z' },
    }, 'h1');
    expect(first.session.contentRevision).toBe(1);
    expect(first.session.metadata).toMatchObject({ title: 'T1', cwd: '/work/a', originMachineId: 'machine-1' });
    expect(first.session.updatedAt).toBe(Date.parse('2026-12-01T10:00:00.000Z'));

    // 不带 originMachineId 的后续写入必须保留已有归属；缺省 updatedAt 时用写入时间。
    const second = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 1, messages: [],
      metadata: { title: 'T2' },
    }, 'h2');
    expect(second.session.contentRevision).toBe(2);
    expect(second.session.metadata).toMatchObject({ title: 'T2', originMachineId: 'machine-1' });
    expect(second.session.cwd).toBe('/work/a');
    expect(second.session.updatedAt).not.toBe(Date.parse('2026-12-01T10:00:00.000Z'));
  });

  it('counts only the replaced middle as deleted when a compaction keeps the tail', async () => {
    const { db, lease } = await fixture();
    const hash = 'b'.repeat(64);
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [
        { role: 'user', parts: [{ partType: 'text', inlinePayload: 'question' }] },
        { role: 'toolResult', metadata: { toolCallId: 'c' }, parts: [{ partType: 'attachment', objectHash: hash, byteSize: 4 }] },
        { role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'tail answer' }] },
      ],
    }, '');
    const compacted = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, compaction: 'clear',
      messages: [
        { role: 'user', parts: [{ partType: 'text', inlinePayload: 'question' }] },
        { role: 'toolResult', metadata: { toolCallId: 'c' }, parts: [{ partType: 'text', inlinePayload: '[cleared]' }] },
        { role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'tail answer' }] },
      ],
    }, '');
    expect(compacted.messages.map((row) => row.parts[0]?.inlinePayload)).toEqual(['question', '[cleared]', 'tail answer']);
    expect(compacted.messages[0]?.id).toBe(first.messages[0]?.id);
    expect(compacted.messages[2]?.id).toBe(first.messages[2]?.id);
    expect(compacted.compactionRuns[0]).toMatchObject({ deletedMessages: 1, deletedParts: 1, deletedBytes: 4 });
    expect(db.sessions.objectState(hash)).toBe('retired');
  });

  it('keeps protected history across a new compact notice, including auxiliary rows and replay', async () => {
    const { db, lease } = await fixture();
    const text = (role: string, inlinePayload: string) => ({ role, parts: [{ partType: 'text', inlinePayload }] });
    const tail = Array.from({ length: 90 }, (_, i) => text('assistant', `keep-${i}`));
    const aux = [text('session', 'prompt'), text('session', 'thinking')];
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0,
      messages: [text('tool', 'drop'), ...tail, ...aux],
    }, '');
    const notice = { ...text('notice', 'done'), kind: 'ui', metadata: { variant: 'compact' } };
    const input: CheckpointInput = {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, compaction: 'strong', idempotencyKey: 'notice',
      messages: [text('assistant', 'summary'), ...tail, notice, ...aux],
    };
    const result = db.sessions.checkpointSession('s', input, 'one');
    expect(result.messages.map(row => row.parts[0]?.inlinePayload)).toEqual(input.messages.map(row => row.parts[0]?.inlinePayload ?? null));
    expect(result.messages.slice(1).filter(row => row.role !== 'notice').map(row => row.parts[0]?.id))
      .toEqual(first.messages.slice(1).map(row => row.parts[0]?.id));
    expect(result.compactionRuns[0]).toMatchObject({ deletedMessages: 1, deletedParts: 1, deletedBytes: 4 });
    expect(db.sessions.checkpointSession('s', input, 'one')).toEqual(result);
  });

  it('does not lose or duplicate the compact notice if the rewritten middle outgrows its gap', async () => {
    const { db, lease } = await fixture();
    const text = (s: string) => ({ role: 'assistant', parts: [{ partType: 'text', inlinePayload: s }] });
    db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [text('old'), text('tail')],
    }, '');
    const updated = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, compaction: 'model',
      messages: [text('one'), text('two'), text('tail'), { ...text('done'), role: 'notice', kind: 'ui', metadata: { variant: 'compact' } }],
    }, '');
    expect(updated.messages.map(row => row.parts[0]?.inlinePayload)).toEqual(['one', 'two', 'tail', 'done']);
  });

  it('replays a compacted result once and rolls back a failed sibling update and usage', async () => {
    const { db, lease } = await fixture();
    const first = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [
        { role: 'toolResult', metadata: { toolCallId: 'c' }, parts: [{ partType: 'tool_result', inlinePayload: 'original' }] },
      ], usage: [{ id: 'existing', idempotencyKey: 'first' }],
    }, '');
    const input: CheckpointInput = {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 1, messages: [], idempotencyKey: 'compact', compaction: 'clear',
      toolResultUpdates: [{ index: 0, toolCallId: 'c', parts: [{ partType: 'tool_result', inlinePayload: 'cleared' }] }],
      usage: [{ id: 'existing', idempotencyKey: 'new' }],
    };
    expect(() => db.sessions.checkpointSession('s', input, 'bad')).toThrow();
    expect(db.sessions.getSessionContents('s')).toEqual(first);
    input.usage = [{ idempotencyKey: 'new' }];
    const after = db.sessions.checkpointSession('s', input, 'good');
    expect(db.sessions.checkpointSession('s', input, 'good')).toEqual(after);
    expect(after.compactionRuns).toHaveLength(1);
    expect(after.usageEvents).toHaveLength(2);
    expect(after.messages[0]?.id).toEqual(first.messages[0]?.id);
    expect(after.messages[0]?.parts[0]?.inlinePayload).toBe('cleared');
  });

  it('rolls back every table when a suffix part is invalid', async () => {
    const { db, lease } = await fixture();
    db.sessions.checkpointSession('s', { leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'kept' }] }] }, '');
    expect(() => db.sessions.checkpointSession('s', { leaseId: lease.id, expectedRevision: 1, keepMessages: 0, messages: [{ role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'new' }, { partType: 'text' }] }] }, '')).toThrow();
    const detail = db.sessions.getSessionContents('s');
    expect(detail.session.contentRevision).toBe(1);
    expect(detail.messages[0]?.parts[0]?.inlinePayload).toBe('kept');
    expect(db.sessions.listChanges()).toHaveLength(2);
  });

  it('rechecks lease and CAS at commit and requires both for replay', async () => {
    const { db, lease } = await fixture();
    const input: CheckpointInput = {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [], idempotencyKey: 'cp',
    };
    expect(db.sessions.checkpointPreflight('s', input, 'hash')).toBeUndefined();
    expect(db.sessions.releaseLease('s', lease.id)).toBe(true);
    const expired = db.sessions.acquireLease('s', 'old-writer', 1, 0);
    expect(() => db.sessions.checkpointSession('s', { ...input, leaseId: expired.id }, 'hash')).toThrow(LeaseRequiredError);
    expect(() => db.sessions.checkpointSession('s', input, 'hash')).toThrow(LeaseRequiredError);

    input.leaseId = db.sessions.acquireLease('s', 'new-writer').id;
    expect(db.sessions.checkpointPreflight('s', input, 'hash')).toBeUndefined();
    db.pluginData.put('s', 'notes', 'state', { newer: true }, 0);
    expect(() => db.sessions.checkpointSession('s', input, 'hash')).toThrow(RevisionConflictError);

    input.expectedRevision = 1;
    expect(db.sessions.checkpointSession('s', input, 'hash').session.contentRevision).toBe(2);
    db.pluginData.put('s', 'notes', 'state', { newer: false }, 1);
    expect(() => db.sessions.checkpointPreflight('s', input, 'hash')).toThrow(RevisionConflictError);
    expect(db.sessions.releaseLease('s', input.leaseId)).toBe(true);
    expect(() => db.sessions.checkpointSession('s', input, 'hash')).toThrow(LeaseRequiredError);
  });

  it('rolls back suffix, refs, turn, metadata, plugins and earlier usage rows on a late usage failure', async () => {
    const { db, lease } = await fixture();
    const hash = 'a'.repeat(64);
    const before = db.sessions.checkpointSession('s', {
      leaseId: lease.id, expectedRevision: 0, keepMessages: 0,
      messages: [{ role: 'assistant', parts: [{ partType: 'attachment', objectHash: hash, byteSize: 4 }] }],
      plugins: { state: { notes: { saved: true } } }, usage: [{ id: 'receipt', idempotencyKey: 'already' }],
    }, '');
    const changes = db.sessions.listChanges();
    const input: CheckpointInput = {
      leaseId: lease.id, expectedRevision: 1, keepMessages: 0, idempotencyKey: 'retry',
      messages: [{ role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'replacement' }] }],
      metadata: { title: 'replacement' }, turn: { id: 'new-turn', status: 'completed' },
      plugins: { state: { notes: { saved: false } } },
      usage: [{ idempotencyKey: 'new-usage' }, { id: 'receipt', idempotencyKey: 'other-key' }],
    };
    expect(() => db.sessions.checkpointSession('s', input, 'failed-hash')).toThrow(/UNIQUE constraint failed: usage_events.id/);
    expect(db.sessions.getSessionContents('s')).toEqual(before);
    expect(db.sessions.objectState(hash)).toBe('live');
    expect(db.sessions.listChanges()).toEqual(changes);
    expect((await db.pluginData.get('s', 'notes', 'state')).version).toBe(1);

    input.usage = [{ idempotencyKey: 'new-usage' }, { idempotencyKey: 'already' }];
    const result = db.sessions.checkpointSession('s', input, 'successful-hash');
    expect(result.session.contentRevision).toBe(2);
    expect(db.sessions.listAccountUsage({ sessionId: 's' }).usageEvents.map((event) => event.idempotencyKey))
      .toEqual(['already', 'new-usage']);
    expect((await db.pluginData.get('s', 'notes', 'state')).version).toBe(2);
  });
});
