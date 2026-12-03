import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseConflictError, RevisionConflictError, openUserDatabase } from './index';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function database(): Promise<Awaited<ReturnType<typeof openUserDatabase>>> {
  const root = await mkdtemp(join(tmpdir(), 'mica-session-storage-'));
  roots.push(root);
  return openUserDatabase(root, 'user-1');
}

describe('session SQLite storage', () => {
  it('initializes all schema tables and appends readable content', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'session-1', title: 'Test' });
    const turn = db.sessions.appendTurn(session.id, { id: 'turn-1' }, 0);
    const message = db.sessions.appendMessage(session.id, { id: 'message-1', turnId: turn.id, role: 'user' }, 1);
    db.sessions.appendPart(message.id, { id: 'part-1', partType: 'text', inlinePayload: 'hello' }, 2);
    const contents = db.sessions.getSessionContents(session.id);

    expect(contents.session.contentRevision).toBe(3);
    expect(contents.turns[0]?.id).toBe('turn-1');
    expect(contents.messages[0]?.parts[0]?.inlinePayload).toBe('hello');
    expect(contents.usageEvents).toHaveLength(0);
    db.close();
  });

  it('keeps usage events after compressing compressible messages', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'session-1' });
    const message = db.sessions.appendMessage(
      session.id,
      {
        id: 'message-1',
        role: 'tool',
        compressible: true,
      },
      0,
    );
    db.sessions.appendPart(message.id, { partType: 'text', inlinePayload: 'tool output', compressible: true }, 1);
    db.sessions.recordUsage(session.id, { idempotencyKey: 'request-1', totalTokens: 42 });
    const run = db.sessions.compactSession(session.id, { expectedContentRevision: 2 });
    const contents = db.sessions.getSessionContents(session.id);

    expect(run.deletedMessages).toBe(1);
    expect(contents.messages).toHaveLength(0);
    expect(contents.usageEvents).toHaveLength(1);
    expect(contents.usageEvents[0]?.totalTokens).toBe(42);
    db.close();
  });

  it('rejects stale content revisions atomically', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'session-1' });
    db.sessions.appendMessage(session.id, { role: 'user' }, 0);
    expect(() => db.sessions.appendMessage(session.id, { role: 'assistant' }, 0)).toThrow(RevisionConflictError);
    expect(db.sessions.getSession(session.id).contentRevision).toBe(1);
    db.close();
  });

  it('supports exclusive leases and release', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'session-1' });
    const lease = db.sessions.acquireLease(session.id, 'writer-a', 60_000, 1000);
    expect(() => db.sessions.acquireLease(session.id, 'writer-b', 60_000, 1001)).toThrow(LeaseConflictError);
    expect(db.sessions.releaseLease(session.id, lease.id)).toBe(true);
    expect(db.sessions.acquireLease(session.id, 'writer-b', 60_000, 1002).ownerId).toBe('writer-b');
    db.close();
  });
});

it('reopens the migration without duplicating it and isolates users', async () => {
  const db = await database();
  db.sessions.createSession({ id: 'same-id' });
  const probe = new Database(db.path, { readonly: true });
  try {
    const tables = probe
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    expect(tables.sort()).toEqual(
      [
        'sessions',
        'turns',
        'messages',
        'parts',
        'usage_events',
        'compaction_runs',
        'session_leases',
        'plugin_data',
        'object_refs',
        'change_log',
        'schema_migrations',
        'checkpoint_receipts',
        'app_settings',
        'machines',
      ].sort(),
    );
    expect(probe.query('SELECT version FROM schema_migrations').all()).toEqual([
      { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 },
    ]);
  } finally {
    probe.close();
    db.close();
  }
  const reopened = await openUserDatabase(roots.at(-1)!, 'user-1');
  const other = await openUserDatabase(roots.at(-1)!, 'user-2');
  try {
    expect(reopened.sessions.listSessions()[0]?.id).toBe('same-id');
    expect(other.sessions.listSessions()).toEqual([]);
  } finally {
    reopened.close();
    other.close();
  }
});

it('preserves mixed-message text, accounts for shared refs and rolls back stale compaction', async () => {
  const db = await database();
  const r = db.sessions;
  try {
    r.createSession({ id: 's' });
    r.appendMessage('s', { id: 'm', role: 'assistant' });
    r.appendPart('m', { partType: 'text', inlinePayload: 'final' });
    const hash = 'a'.repeat(64),
      key = 'users/user-1/objects/aa/' + hash;
    r.appendPart('m', { partType: 'image', objectHash: hash, byteSize: 50 });
    const pin = r.createObjectRef({ objectHash: hash, objectKey: key, byteSize: 50 });
    const usage = r.recordUsage('s', { idempotencyKey: 'u', totalTokens: 10 });
    expect(r.recordUsage('s', { idempotencyKey: 'u', totalTokens: 10 })).toEqual(usage);
    const changes = r.listChanges();
    expect(() => r.compactSession('s', { expectedContentRevision: 2 })).toThrow(RevisionConflictError);
    expect(r.getSessionContents('s').messages[0]?.parts).toHaveLength(2);
    expect(r.listChanges()).toEqual(changes);
    const run = r.compactSession('s', { expectedContentRevision: 3 });
    expect([run.deletedMessages, run.deletedParts, run.deletedBytes]).toEqual([0, 1, 50]);
    expect(r.getSessionContents('s').messages[0]?.parts.map((p) => p.inlinePayload)).toEqual(['final']);
    expect(r.listChanges({ after: changes.at(-1)!.cursor })).toHaveLength(1);
    expect(r.listUsage('s')).toEqual([usage]);
    expect(r.listObjectDeleteCandidates()).toEqual([]);
    expect(r.deleteObjectRef(pin.id)).toBe(true);
    expect(r.listObjectDeleteCandidates()[0]?.objectHash).toBe(hash);
  } finally {
    db.close();
  }
});

it('rotates the lease token on expiry', async () => {
  const db = await database(),
    r = db.sessions;
  try {
    r.createSession({ id: 's' });
    const a = r.acquireLease('s', 'a', 10, 0);
    const b = r.acquireLease('s', 'b', 10, 10);
    expect(a.id).not.toBe(b.id);
    expect(r.releaseLease('s', a.id)).toBe(false);
    expect(r.releaseLease('s', b.id)).toBe(true);
  } finally {
    db.close();
  }
});

it('drops assistant messages whose only parts were compacted away', async () => {
  const db = await database(),
    r = db.sessions;
  try {
    r.createSession({ id: 's' });
    r.appendMessage('s', { id: 'user', role: 'user' });
    r.appendPart('user', { partType: 'text', inlinePayload: 'run it' });
    // 只有一次工具调用的助手消息：正文为空，唯一的 part 是可压缩的 tool_call。
    r.appendMessage('s', { id: 'assistant', role: 'assistant' });
    r.appendPart('assistant', { partType: 'tool_call', inlinePayload: '{"command":"echo hi"}', compressible: true });
    r.appendMessage('s', { id: 'tool', role: 'toolResult', compressible: true });
    r.appendPart('tool', { partType: 'tool_result', inlinePayload: 'hi', compressible: true });
    r.appendMessage('s', { id: 'final', role: 'assistant' });
    r.appendPart('final', { partType: 'text', inlinePayload: 'done' });

    const run = r.compactSession('s', { expectedContentRevision: r.getSession('s').contentRevision });
    expect(run.deletedParts).toBe(2);
    expect(run.deletedMessages).toBe(2);
    expect(r.getSessionContents('s').messages.map((message) => message.id)).toEqual(['user', 'final']);
    // 账单与压缩统计不随正文删除。
    expect(r.listUsage('s')).toEqual([]);
    expect(r.getSessionContents('s').compactionRuns.map((item) => item.id)).toEqual([run.id]);
  } finally {
    db.close();
  }
});
