import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listRecentSessions, listSessionTurnLeases } from './liveSessions.js';
import { closeLocalSessionDatabase, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import {
  acquireSessionTurnLease,
  localSessionDatabasePath,
  SessionStore,
  type PersistedSession,
} from './sessionStore.js';

let home: string;
let path: string;
let store: SessionStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-live-sessions-'));
  path = localSessionDatabasePath(home);
  store = new SessionStore(path);
});

afterEach(() => {
  closeLocalSessionDatabase(path);
  rmSync(home, { recursive: true, force: true });
});

function saveSession(id: string, updatedAt: string): PersistedSession {
  const session: PersistedSession = {
    version: 1,
    id,
    title: '修复 "登录" 超时',
    createdAt: updatedAt,
    updatedAt,
    cwd: '/tmp/project',
    turnState: 'running',
    snapshot: {
      messageFormat: 'pi-ai-v1',
      providerId: 'mock',
      protocol: 'openai_responses',
      model: 'mock-chat',
      effort: 'none',
      role: 'default',
      messages: [],
      conversationMessages: [],
      usageHistory: [],
      lastUsage: undefined,
    },
  };
  store.save(session);
  return session;
}

describe('live session metadata from SQLite', () => {
  it('joins a live lease to the session summary and marks a dead owner as stale', () => {
    expect(listSessionTurnLeases({ databasePath: path })).toEqual([]);
    const session = saveSession('live', '2026-10-02T03:04:05.000Z');
    const lease = acquireSessionTurnLease(session.id, path)!;
    const database = openLocalSessionDatabase(path, true);
    statement(database, 'INSERT INTO turn_leases (session_id, pid, token, created_at) VALUES (?, ?, ?, ?)').run(
      'dead',
      999999999,
      'old',
      '2026-01-01T00:00:00.000Z',
    );
    try {
      // Corrupt only the body to prove this path never deserializes the checkpoint.
      statement(database, 'UPDATE session_snapshots SET session_json = ? WHERE id = ?').run('{broken', session.id);
      expect(listSessionTurnLeases({ databasePath: path })).toMatchObject([
        { sessionId: 'dead', alive: false },
        {
          sessionId: session.id,
          pid: process.pid,
          alive: true,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          turnState: 'running',
          model: 'mock-chat',
        },
      ]);
    } finally {
      lease.release();
    }
  });

  it('filters recent sessions by stored update and write time, newest first and limited', async () => {
    const since = Date.parse('2026-10-02T05:00:00.000Z');
    expect(await listRecentSessions({ databasePath: path, since })).toEqual([]);
    saveSession('older', '2026-10-02T05:10:00.000Z');
    saveSession('stale', '2026-10-01T05:10:00.000Z');
    saveSession('newer', '2026-10-02T05:30:00.000Z');
    expect(await listRecentSessions({ databasePath: path, since, limit: 1 })).toMatchObject([
      { sessionId: 'newer' },
    ]);
    expect((await listRecentSessions({ databasePath: path, since })).map((row) => row.sessionId)).toEqual([
      'newer',
      'older',
    ]);
  });

  it('reads recent sessions from the session service in cloud mode, keeping this machine only', async () => {
    // 云模式没有本地会话库：这里存的本地会话不该决定结果，读的是服务端的会话列表。
    saveSession('local-only', '2026-10-02T05:30:00.000Z');
    const previous = process.env.MICA_SESSION_SERVICE_URL;
    process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:9/';
    try {
      const since = Date.parse('2026-10-02T05:00:00.000Z');
      const cursors: Array<string | undefined> = [];
      const output = await listRecentSessions({
        since,
        selfMachineIds: ['machine-a'],
        cloudClient: {
          list: async (_limit, cursor) => {
            cursors.push(cursor);
            return cursor === undefined
              ? {
                  sessions: [
                    { id: 'busy', updatedAt: since + 60_000, running: true, originMachineId: 'machine-a' },
                    { id: 'elsewhere', updatedAt: since + 30_000, originMachineId: 'machine-b' },
                    { id: 'mine', title: '刚结束', cwd: '/repo', updatedAt: since + 20_000, originMachineId: 'machine-a' },
                  ],
                  nextCursor: '500',
                }
              : {
                  sessions: [{ id: 'expired', updatedAt: since - 1, originMachineId: 'machine-a' }],
                  nextCursor: '1000',
                };
          },
        },
      });
      expect(output).toEqual([
        {
          sessionId: 'mine',
          title: '刚结束',
          cwd: '/repo',
          updatedAt: new Date(since + 20_000).toISOString(),
          writtenAt: new Date(since + 20_000).toISOString(),
        },
      ]);
      // 第二页已经越过窗口就该停下，不再继续翻页。
      expect(cursors).toEqual([undefined, '500']);
    } finally {
      if (previous === undefined) delete process.env.MICA_SESSION_SERVICE_URL;
      else process.env.MICA_SESSION_SERVICE_URL = previous;
    }
  });
});
