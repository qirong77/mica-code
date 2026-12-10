import { afterEach, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './index.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('reconciles crashed running turns without touching leased or completed sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mica-session-repair-'));
  roots.push(root);
  const db = await openUserDatabase(root, 'user-1');
  try {
    for (const [id, state] of [
      ['stale', 'running'],
      ['leased', 'running'],
      ['done', 'completed'],
    ] as const) {
      db.sessions.createSession({ id, metadata: { turnState: state } });
    }
    db.sessions.acquireLease('leased', 'live-client');

    expect(db.reconcileStaleTurns()).toBe(1);
    expect(db.sessions.getSession('stale').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('leased').metadata.turnState).toBe('running');
    expect(db.sessions.getSession('done').metadata.turnState).toBe('completed');
    expect(db.reconcileStaleTurns()).toBe(0);
  } finally {
    db.close();
  }
});
