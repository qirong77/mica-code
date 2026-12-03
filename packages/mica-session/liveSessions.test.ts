import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listRecentSessionFiles, listSessionTurnLocks } from './liveSessions.js';
import { closeLocalSessionDatabase, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import {
  acquireSessionTurnLease,
  localSessionDatabasePath,
  SessionStore,
  type PersistedSession,
} from './sessionStore.js';

let home: string;
let sessionDir: string;
let path: string;
let store: SessionStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-live-sessions-'));
  sessionDir = join(home, 'sessions');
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
    expect(listSessionTurnLocks({ sessionDir })).toEqual([]);
    const session = saveSession('live', '2026-10-02T03:04:05.000Z');
    const lease = acquireSessionTurnLease(session.id, sessionDir)!;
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
      expect(listSessionTurnLocks({ sessionDir })).toMatchObject([
        { sessionId: 'dead', alive: false },
        {
          sessionId: session.id,
          pid: process.pid,
          alive: true,
          lockPath: path,
          sessionPath: path,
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

  it('filters recent sessions by stored update and write time, newest first and limited', () => {
    const since = Date.parse('2026-10-02T05:00:00.000Z');
    expect(listRecentSessionFiles({ sessionDir, since })).toEqual([]);
    saveSession('older', '2026-10-02T05:10:00.000Z');
    saveSession('stale', '2026-10-01T05:10:00.000Z');
    saveSession('newer', '2026-10-02T05:30:00.000Z');
    expect(listRecentSessionFiles({ sessionDir, since, limit: 1 })).toMatchObject([
      { sessionId: 'newer', sessionPath: path },
    ]);
    expect(listRecentSessionFiles({ sessionDir, since }).map((row) => row.sessionId)).toEqual(['newer', 'older']);
  });
});
