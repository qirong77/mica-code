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

  it('loads only first-paint conversation rows and text parts', async () => {
    const db = await database();
    const r = db.sessions;
    r.createSession({ id: 'session-1' });
    const user = r.appendMessage('session-1', { id: 'user', role: 'user' });
    r.appendPart(user.id, { partType: 'text', inlinePayload: 'question' });
    r.appendPart(user.id, { partType: 'attachment', inlinePayload: 'hidden attachment' });
    const assistant = r.appendMessage('session-1', { id: 'assistant', role: 'assistant' });
    r.appendPart(assistant.id, { partType: 'text', inlinePayload: 'answer' });
    r.appendPart(assistant.id, { partType: 'reasoning', inlinePayload: 'private reasoning' });
    r.appendPart(assistant.id, { partType: 'tool_call', inlinePayload: '{"command":"pwd"}' });
    const tool = r.appendMessage('session-1', { id: 'tool', role: 'toolResult' });
    r.appendPart(tool.id, { partType: 'tool_result', inlinePayload: 'workspace' });
    const notice = r.appendMessage('session-1', { id: 'notice', role: 'notice' });
    r.appendPart(notice.id, { partType: 'text', inlinePayload: 'notice text' });

    const history = r.getSessionHistoryContents('session-1');
    expect(history.messages.map((message) => message.id)).toEqual(['user', 'assistant', 'notice']);
    expect(history.messages.map((message) => message.parts.map((part) => part.partType))).toEqual([
      ['text'],
      ['text'],
      ['text'],
    ]);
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

  it('exposes the conflicting lease kind and expiry, and settles stale running turns on handover', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'lease-details' });
    db.sessions.acquireLease(session.id, 'writer-a', 60_000, 1000);
    const running = db.sessions.appendTurn(session.id, { status: 'running', startedAt: 1000 });
    let conflict: LeaseConflictError | undefined;
    try {
      db.sessions.acquireLease(session.id, 'writer-b', 60_000, 1001);
    } catch (error) {
      conflict = error as LeaseConflictError;
    }
    expect(conflict).toBeInstanceOf(LeaseConflictError);
    expect(conflict?.details).toEqual({
      sessionId: session.id,
      lease: { kind: 'turn', expiresAt: 61_000 },
    });
    // 冲突不能动还活着的那一轮。
    expect(db.sessions.getSessionContents(session.id).turns.find((turn) => turn.id === running.id)?.status).toBe('running');

    // 租约过期后换手成功：上一位 writer 留下的 running 行不可能再有收尾，就地收敛。
    db.sessions.acquireLease(session.id, 'writer-b', 60_000, 61_001);
    const handedOver = db.sessions.getSessionContents(session.id).turns.find((turn) => turn.id === running.id);
    expect(handedOver).toMatchObject({ status: 'aborted', errorCode: 'lease_reclaimed' });
    expect(handedOver?.finishedAt).toBe(61_001);

    // 同一 owner 续租是这一轮自己在跑，不能把它的 running 行关掉。
    const nextTurn = db.sessions.appendTurn(session.id, { status: 'running', startedAt: 62_000 });
    const leaseB = db.sessions.acquireLease(session.id, 'writer-b', 60_000, 62_000);
    expect(db.sessions.getSessionContents(session.id).turns.find((turn) => turn.id === nextTurn.id)?.status).toBe('running');

    // 安静租约（改名/移动这类一次性维护写）挡住别人时，类型报 idle：排障时能和
    // 「有一轮正在跑」区分开。
    db.sessions.releaseLease(session.id, leaseB.id);
    db.sessions.acquireLease(session.id, 'host-op', 30_000, 80_000, false, true);
    let idleConflict: LeaseConflictError | undefined;
    try {
      db.sessions.acquireLease(session.id, 'writer-d', 60_000, 80_001);
    } catch (error) {
      idleConflict = error as LeaseConflictError;
    }
    expect(idleConflict?.details.lease).toEqual({ kind: 'idle', expiresAt: 110_000 });
    db.close();
  });

  it('deletes FTS rows by the indexed part mapping instead of scanning part_id', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'fts-session' });
    const message = db.sessions.appendMessage(session.id, { id: 'fts-message', role: 'user' }, 0);
    db.sessions.appendPart(message.id, { id: 'fts-part', partType: 'text', inlinePayload: 'searchable needle' }, 1);
    db.drainSearchIndex();
    expect((await db.sessions.searchContents('needle', 10)).hits).toHaveLength(1);
    const probe = new Database(db.path);
    try {
      expect(probe.query('SELECT part_id FROM parts_fts_map').all()).toEqual([{ part_id: 'fts-part' }]);
      probe.query("DELETE FROM parts WHERE id = 'fts-part'").run();
      db.drainSearchIndex();
      expect(probe.query('SELECT COUNT(*) AS count FROM parts_fts_map').get()).toEqual({ count: 0 });
      expect(probe.query("SELECT COUNT(*) AS count FROM parts_fts WHERE part_id = 'fts-part'").get()).toEqual({
        count: 0,
      });
    } finally {
      probe.close();
    }
    expect((await db.sessions.searchContents('needle', 10)).hits).toEqual([]);
    db.close();
  });

  it('finds 1–2 character queries in recent session text without a full-table LIKE scan', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'short-query-session' });
    const message = db.sessions.appendMessage(session.id, { id: 'short-query-message', role: 'user' }, 0);
    db.sessions.appendPart(message.id, { id: 'short-query-part', partType: 'text', inlinePayload: '把压缩包解开' }, 1);
    db.sessions.appendPart(message.id, { id: 'short-query-ascii', partType: 'text', inlinePayload: 'Needle 在这里' }, 2);
    db.drainSearchIndex();
    // 两个字必须能搜到正文：trigram 只支持 ≥3 字符，短词走的是近优先分片扫描。
    const twoChars = await db.sessions.searchContents('压缩', 10);
    expect(twoChars.hits.map((hit) => hit.sessionId)).toEqual(['short-query-session']);
    expect(twoChars.partial).toBe(false);
    const oneChar = await db.sessions.searchContents('压', 10);
    expect(oneChar.hits.map((hit) => hit.sessionId)).toEqual(['short-query-session']);
    // 大小写：LIKE 时代不区分 ASCII 大小写，短词路径还得保持一致。
    expect((await db.sessions.searchContents('NE', 10)).hits.map((hit) => hit.text)).toEqual(['Needle 在这里']);
    // 打字时同一个词会被连发好几次：几秒内重复问应当复用同一次扫描，而不是重扫一遍。
    expect(await db.sessions.searchContents('压缩', 10)).toBe(twoChars);
    db.close();
  });

  it('drops cached short-query results once the content changes', async () => {
    const db = await database();
    const session = db.sessions.createSession({ id: 'cache-session' });
    const message = db.sessions.appendMessage(session.id, { id: 'cache-message', role: 'user' }, 0);
    db.sessions.appendPart(message.id, { id: 'cache-part-1', partType: 'text', inlinePayload: '压缩包在这里' }, 1);
    db.drainSearchIndex();
    expect((await db.sessions.searchContents('压缩', 10)).hits).toHaveLength(1);
    db.sessions.appendPart(message.id, { id: 'cache-part-2', partType: 'text', inlinePayload: '再压缩一次' }, 2);
    db.drainSearchIndex();
    // 写事务提交后复用结果必须作废，否则压缩/删除之后还会答出已经不存在的片段。
    expect((await db.sessions.searchContents('压缩', 10)).hits).toHaveLength(2);
    db.close();
  });

  it('drops the cached session list as soon as a session is written', async () => {
    const db = await database();
    db.sessions.createSession({ id: 'list-cache-a', title: 'a' });
    expect(db.sessions.listSessions({ limit: 10 }).map((row) => row.id)).toEqual(['list-cache-a']);
    db.sessions.createSession({ id: 'list-cache-b', title: 'b' });
    // 列表结果被复用，但写事务提交后必须作废，否则侧栏会一直看不到新会话。
    expect(db.sessions.listSessions({ limit: 10 }).map((row) => row.id)).toEqual(['list-cache-b', 'list-cache-a']);
    db.close();
  });

  it('revalidates large directory links by revision and resolves aliases from the current snapshot', async () => {
    const db = await database();
    try {
      const r = db.sessions;
      const machineId = '11111111-1111-4111-8111-111111111111';
      r.createSession({ id: 'root', metadata: { originMachineId: machineId } });
      r.createSession({ id: 'child', parentSessionId: 'root', metadata: { forkedFromSessionId: 'root' } });
      const first = r.syncSessionList();
      expect(first.sessions.find(row => row.id === 'child')?.metadata.forkedFromSessionId).toBe('root');
      db.machines.register({ machineId, machineName: 'Laptop', previousIds: [] }, 'laptop');
      const lease = r.acquireLease('child', 'owner');
      r.checkpointSession('child', {
        leaseId: lease.id, expectedRevision: 0, keepMessages: 0, messages: [], metadata: { parentSessionId: null },
      }, '');
      r.createSession({ id: 'new', parentSessionId: 'root', metadata: { forkedFromSessionId: 'root' } });
      const page = r.listSessions({ limit: 500 });
      expect(page.find(row => row.id === 'child')).toMatchObject({ parentSessionId: null, contentRevision: 1 });
      expect(page.find(row => row.id === 'child')?.metadata.forkedFromSessionId).toBeUndefined();
      expect(page.find(row => row.id === 'new')?.metadata.forkedFromSessionId).toBe('root');
      expect(page.find(row => row.id === 'root')?.metadata.originMachineName).toBe('Laptop');
      expect(r.syncSessionList().sessions).toEqual(page);
    } finally {
      db.close();
    }
  });

  it('resolves current and retired machine ids to the registered display name', async () => {
    const db = await database();
    const current = '11111111-1111-4111-8111-111111111111';
    const retired = '22222222-2222-4222-8222-222222222222';
    db.machines.register(
      { machineId: current, machineName: '家里的 MAC', previousIds: [retired] },
      '家里的 mac',
    );
    db.sessions.createSession({
      id: 'current-origin',
      metadata: { originMachineId: current },
    });
    db.sessions.createSession({
      id: 'retired-origin',
      metadata: { originMachineId: retired },
    });
    const rows = db.sessions.listSessions({ limit: 10 });
    expect(rows.find((row) => row.id === 'current-origin')?.metadata).toMatchObject({
      originMachineId: current,
      originMachineName: '家里的 MAC',
    });
    expect(rows.find((row) => row.id === 'retired-origin')?.metadata).toMatchObject({
      originMachineId: retired,
      originMachineName: '家里的 MAC',
    });
    db.close();
  });

  it('returns more than the old 500-row list hard cap and keeps ownership metadata', async () => {
    const db = await database();
    const marker = 'origin-machine';
    const session = db.sessions.createSession({
      id: 'session-0',
      title: 'zero',
      metadata: { originMachineId: marker },
    });
    expect(db.sessions.getSession(session.id).metadata.originMachineId).toBe(marker);
    const probe = new Database(db.path);
    try {
      const insert = probe.query(`INSERT INTO sessions
        (id, user_id, title, cwd, status, created_at, updated_at, content_revision, metadata_json)
        VALUES (?, 'user-1', ?, NULL, 'active', ?, ?, 0, '{}')`);
      probe.transaction(() => {
        for (let index = 1; index <= 500; index++) {
          const at = 1_000 + index;
          insert.run(`session-${index}`, `session ${index}`, at, at);
        }
      })();
    } finally {
      probe.close();
    }
    expect(db.sessions.listSessions({ limit: 2_000 })).toHaveLength(501);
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
      .map((r) => r.name)
      .filter((name) => !/^parts_fts_(?:config|content|data|docsize|idx)$/.test(name));
    expect(tables.sort()).toEqual(
      [
        'sessions',
        'turns',
        'messages',
        'parts',
        'usage_events',
        'usage_daily',
        'compaction_runs',
        'session_leases',
        'plugin_data',
        'object_refs',
        'change_log',
        'schema_migrations',
        'checkpoint_receipts',
        'app_settings',
        'machines',
        'threads',
        'parts_fts',
        'parts_fts_map',
        'parts_fts_queue',
      ].sort(),
    );
    expect(probe.query('SELECT version FROM schema_migrations').all()).toEqual([
      { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 },
      { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 },
      { version: 14 }, { version: 15 }, { version: 16 },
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

it('backfills the denormalized origin machine column from v14 metadata', async () => {
  const db = await database();
  const originMachineId = '11111111-1111-4111-8111-111111111111';
  db.sessions.createSession({
    id: 'legacy-origin',
    metadata: { originMachineId },
  });
  db.close();
  const legacy = new Database(db.path);
  try {
    legacy.exec(`
      ALTER TABLE sessions DROP COLUMN origin_machine_id;
      DELETE FROM schema_migrations WHERE version IN (15, 16);
    `);
  } finally {
    legacy.close();
  }
  const upgraded = await openUserDatabase(roots.at(-1)!, 'user-1');
  const probe = new Database(upgraded.path, { readonly: true });
  try {
    expect(upgraded.sessions.listSessions()[0]?.metadata.originMachineId).toBe(originMachineId);
    expect(
      probe.query('SELECT origin_machine_id FROM sessions WHERE id = ?').get('legacy-origin'),
    ).toEqual({ origin_machine_id: originMachineId });
  } finally {
    probe.close();
    upgraded.close();
  }
});

it('removes the retired machine runtime URL without losing registered machines', async () => {
  const db = await database();
  db.close();
  const legacy = new Database(db.path);
  try {
    legacy.exec(`
      DROP TRIGGER IF EXISTS parts_fts_enqueue_insert;
      DROP TRIGGER IF EXISTS parts_fts_enqueue_delete;
      DROP TRIGGER IF EXISTS parts_fts_enqueue_update;
      DROP TABLE IF EXISTS parts_fts_queue;
      ALTER TABLE machines ADD COLUMN runtime_url TEXT;
      DELETE FROM schema_migrations WHERE version IN (11, 12, 13, 14, 15, 16);
      INSERT INTO machines (machine_id, machine_name, name_key, runtime_url)
      VALUES ('11111111-1111-4111-8111-111111111111', 'Travel Mac', 'travel mac', 'http://192.168.1.2:8787');
    `);
  } finally {
    legacy.close();
  }

  const upgraded = await openUserDatabase(roots.at(-1)!, 'user-1');
  try {
    const probe = new Database(upgraded.path, { readonly: true });
    try {
      expect(
        probe
          .query<{ name: string }, []>('PRAGMA table_info(machines)')
          .all()
          .map((column) => column.name),
      ).not.toContain('runtime_url');
      expect(
        probe.query<{ machineName: string }, []>(
          'SELECT machine_name AS machineName FROM machines',
        ).all(),
      ).toEqual([{ machineName: 'Travel Mac' }]);
    } finally {
      probe.close();
    }
  } finally {
    upgraded.close();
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

it('clears tool results in place without deleting their messages or identity', async () => {
  const db = await database();
  const r = db.sessions;
  try {
    r.createSession({ id: 's' });
    r.appendMessage('s', { id: 'tool', role: 'toolResult', metadata: { toolCallId: 'call-1', toolName: 'read_file' } });
    r.appendPart('tool', { partType: 'tool_result', inlinePayload: 'large output', compressible: true });
    r.appendPart('tool', { partType: 'tool_details', inlinePayload: '{"details":"duplicate"}', compressible: true });
    const run = r.compactSession('s', {
      expectedContentRevision: r.getSession('s').contentRevision,
      toolResultsOnly: true,
    });
    const message = r.getSessionContents('s').messages[0]!;
    expect(message.id).toBe('tool');
    expect(message.metadata).toMatchObject({ toolCallId: 'call-1', toolName: 'read_file' });
    expect(message.parts).toMatchObject([
      { partType: 'tool_result', inlinePayload: '[Tool output cleared]' },
    ]);
    expect(run.deletedMessages).toBe(0);
    expect(run.deletedParts).toBe(2);
  } finally {
    db.close();
  }
});
