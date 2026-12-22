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
      ['idled', 'running'],
      ['leased', 'running'],
      ['done', 'completed'],
    ] as const) {
      db.sessions.createSession({ id, metadata: { turnState: state } });
    }
    // turns 表里的 running 行由客户端在收尾 checkpoint 里更新；宿主被杀时这行也会
    // 留下来（见 2026-12-22 bki0yl 事故）。有活租约的会话那一行不能被当成死行。
    db.sessions.acquireLease('leased', 'live-client');
    // 预热租约只是休眠的占位，不算还有人在写。
    db.sessions.acquireLease('warmed', 'prewarm', 20_000, undefined, true);
    // 安静租约只保护轮次外维护写入，同样不能 keep a crashed turn alive.
    db.sessions.acquireLease('idled', 'maintenance', 20_000, undefined, false, true);
    const staleTurn = db.sessions.appendTurn('stale', { status: 'running', startedAt: 1000 });
    const idledTurn = db.sessions.appendTurn('idled', { status: 'running', startedAt: 1000 });
    const leasedTurn = db.sessions.appendTurn('leased', { status: 'running', startedAt: 1000 });

    expect(db.reconcileStaleTurns()).toBe(3);
    expect(db.sessions.getSession('stale').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('warmed').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('idled').metadata.turnState).toBe('aborted');
    expect(db.sessions.getSession('leased').metadata.turnState).toBe('running');
    expect(db.sessions.getSession('done').metadata.turnState).toBe('completed');
    const staleRow = db.sessions.getSessionContents('stale').turns.find((turn) => turn.id === staleTurn.id);
    expect(staleRow).toMatchObject({ status: 'aborted', errorCode: 'stale_turn_reconciled' });
    expect(staleRow?.finishedAt).not.toBeNull();
    const idledRow = db.sessions.getSessionContents('idled').turns.find((turn) => turn.id === idledTurn.id);
    expect(idledRow).toMatchObject({ status: 'aborted', errorCode: 'stale_turn_reconciled' });
    const leasedRow = db.sessions.getSessionContents('leased').turns.find((turn) => turn.id === leasedTurn.id);
    expect(leasedRow?.status).toBe('running');
    expect(db.reconcileStaleTurns()).toBe(0);
  } finally {
    db.close();
  }
});
