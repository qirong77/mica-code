import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireSessionTurnLease } from './sessionStore.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mica-live-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const display = { baseRevision: 1, savedRevision: 2, text: 'partial', activity: [] };
const path = (ext: string) => join(dir, '.turn-locks', `session.${ext}`);
const read = (ext: string) => JSON.parse(readFileSync(path(ext), 'utf8'));

it('only publishes on demand; atomically replaces a private file under the matching lease', () => {
  const lease = acquireSessionTurnLease('session', dir)!;
  expect(existsSync(path('live'))).toBe(false);
  lease.publishLive(display);
  const inode = statSync(path('live')).ino;
  expect(statSync(path('live')).mode & 0o777).toBe(0o600);
  expect(read('live')).toEqual({
    version: 1,
    sessionId: 'session',
    token: read('lock').token,
    sequence: 1,
    ...display,
  });
  lease.publishLive({ ...display, text: 'second' });
  expect(statSync(path('live')).ino).not.toBe(inode);
  expect(read('live')).toMatchObject({ sequence: 2, text: 'second' });
  lease.publishLive({ ...display, text: '字'.repeat(180_000) });
  expect(read('live').sequence).toBe(2);
  lease.release();
  expect(existsSync(path('live'))).toBe(false);
});

it('rejects stale writes and cleanup even when the replacement holds a lock in the same PID', () => {
  const first = acquireSessionTurnLease('session', dir)!;
  first.publishLive(display);
  rmSync(path('lock'));
  const next = acquireSessionTurnLease('session', dir)!;
  expect(existsSync(path('live'))).toBe(false); // crash residue is not a new turn
  next.publishLive({ ...display, text: 'new' });
  first.publishLive(display);
  first.release();
  expect(read('live')).toMatchObject({ text: 'new', sequence: 1, token: read('lock').token });
  next.release();
  expect(existsSync(path('live'))).toBe(false);
});

it('a broken live path never prevents executing or releasing a turn', () => {
  const lease = acquireSessionTurnLease('session', dir)!;
  mkdirSync(path('live'));
  expect(() => lease.publishLive(display)).not.toThrow();
  expect(lease.isHeld()).toBe(true);
  lease.release();
  expect(existsSync(path('lock'))).toBe(false);
});
