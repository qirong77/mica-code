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
      ['warmed', 'running'],
      ['leased', 'running'],
      ['done', 'completed'],
    ] as const) {
      db.sessions.createSession({ id, metadata: { turnState: state } });
    }
    db.sessions.acquireLease('leased', 'live-client');
    // 预热租约只是休眠的占位，不算还有人在写。
    db.sessions.acquireLease('warmed', 'prewarm', 20_000, undefined, true);

    expect(db.reconcileStaleTurns()).toBe(2);
    expect(db.sessions.getSession('stale').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('warmed').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('leased').metadata.turnState).toBe('running');
    expect(db.sessions.getSession('done').metadata.turnState).toBe('completed');
    expect(db.reconcileStaleTurns()).toBe(0);
  } finally {
    db.close();
  }
});
