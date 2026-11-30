import { afterEach, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState, type SyncState } from '@packages/mica-sync/types.js';
import { openSyncCheckpoints, readSyncState } from './sync-checkpoints.js';

const areas: string[] = [];
const identity = { machineId: 'local', serverUrl: 'https://example.test/sync', accountId: 'first' };
const base = () => emptyState({ ...identity, spaceId: 'default' });
const row = { version: 1, hash: 'a'.repeat(64), mtimeMs: 10, size: 1, updatedAt: '2026-01-01T00:00:00Z' };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mica-checkpoint-'));
  areas.push(dir);
  return join(dir, 'state.json');
}
afterEach(() => { for (const dir of areas.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('recovers individual receipts and pending downloads without rewriting the entire baseline', () => {
  const file = fixture();
  const existing = base();
  for (let i = 0; i < 3000; i++) existing.documents[`images/img-${i}`] = row;
  writeFileSync(file, JSON.stringify({ ...existing, ...identity }));
  const writer = openSyncCheckpoints(file, identity, base());
  writer.save(writer.state);
  const snapshot = readFileSync(file);
  expect(JSON.parse(snapshot.toString()).version).toBe(2);
  const state: SyncState = { ...writer.state, cursor: 6, documents: { ...existing.documents, 'images/new': row }, pending: {} };
  const key = 'sessions/other.json';
  state.pending![key] = { ...row, key, cursor: 6, machineId: 'remote', kind: 'session', deleted: false };
  writer.save(state);
  expect(readFileSync(file).equals(snapshot)).toBe(true);
  expect(statSync(`${file}.journal`).size).toBeLessThan(1000);
  expect(readSyncState(file)).toMatchObject({ cursor: 6, pending: state.pending, documents: { 'images/new': row } });
  delete state.pending![key];
  writer.save(state);
  expect(readSyncState(file).pending).toEqual({});
});

it('trims only a torn tail under the writer lock and rejects a gap in a complete journal', () => {
  const file = fixture();
  const a = openSyncCheckpoints(file, identity, base());
  a.save(a.state);
  a.save({ ...a.state, cursor: 2 });
  appendFileSync(`${file}.journal`, '{"partial":');
  expect(readSyncState(file).cursor).toBe(2);
  const b = openSyncCheckpoints(file, identity, base());
  b.save({ ...b.state, cursor: 3 });
  expect(readSyncState(file).cursor).toBe(3);
  const last = JSON.parse(readFileSync(`${file}.journal`, 'utf8').trim().split('\n').at(-1)!);
  appendFileSync(`${file}.journal`, `${JSON.stringify({ ...last, seq: last.seq + 2 })}\n`);
  expect(() => readSyncState(file)).toThrow('不连续');
});

it('ignores a retired journal after snapshot publication or an account switch', () => {
  const file = fixture();
  const a = openSyncCheckpoints(file, identity, base());
  a.save(a.state);
  a.save({ ...a.state, cursor: 12 });
  const oldJournal = readFileSync(`${file}.journal`);
  const next = openSyncCheckpoints(file, { ...identity, accountId: 'second' }, base());
  expect(next.state.cursor).toBe(0);
  next.save(next.state);
  writeFileSync(`${file}.journal`, oldJournal);
  expect(readSyncState(file)).toMatchObject({ accountId: 'second', cursor: 0 });
});
