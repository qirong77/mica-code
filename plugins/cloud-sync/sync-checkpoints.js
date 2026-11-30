import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, truncateSync } from 'node:fs';
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js';

// Each receipt is durable before another request. Compact a bounded journal instead
// of rewriting thousands of unchanged baselines after every single file.
const MAX_ROWS = 128;
const MAX_BYTES = 512 * 1024;

function optionalBytes(path) {
  try { return readFileSync(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function apply(map, updates) {
  for (const [key, value] of updates) {
    if (typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error('同步检查点含无效文档键');
    }
    if (value === null) delete map[key];
    else map[key] = value;
  }
}

function load(file, repairTail = false) {
  const raw = optionalBytes(file);
  const journal = `${file}.journal`;
  if (!raw) {
    if (optionalBytes(journal)?.length) throw new Error('本机同步检查点缺少基础快照');
    return { state: null, sequence: 0, bytes: 0 };
  }
  const state = JSON.parse(raw.toString('utf8'));
  const format = state?.version;
  if (![1, 2].includes(format) || (format === 2 && !state.checkpointEpoch) || !Number.isSafeInteger(state.cursor) || state.cursor < 0 || !state.documents || typeof state.documents !== 'object' || Array.isArray(state.documents)) {
    throw new Error('本机同步进度文件无效');
  }
  // The in-memory engine state stays independent of the disk envelope version.
  state.version = 1;
  const data = optionalBytes(journal);
  const complete = data ? data.lastIndexOf(10) + 1 : 0;
  // Only the process holding the sync lease may trim a torn append. Read-only
  // status snapshots can safely ignore the uncommitted tail.
  if (repairTail && data && complete < data.length) truncateSync(journal, complete);
  let sequence = 0;
  if (complete && state.checkpointEpoch) {
    for (const line of data.subarray(0, complete - 1).toString('utf8').split('\n')) {
      const row = JSON.parse(line);
      // A snapshot rename may have succeeded just before the previous writer exited.
      if (row.epoch !== state.checkpointEpoch) continue;
      if (row.seq !== sequence + 1 || !Number.isSafeInteger(row.cursor) || row.cursor < state.cursor) throw new Error('本机同步检查点不连续');
      sequence = row.seq;
      apply(state.documents, row.docs);
      state.pending ??= {};
      apply(state.pending, row.pending);
      state.cursor = row.cursor;
      state.lastSyncAt = row.lastSyncAt ?? undefined;
      state.lastError = row.lastError ?? undefined;
    }
  }
  return { state, format, sequence, bytes: complete };
}

export function readSyncState(file) { return load(file).state; }

function delta(previous, current) {
  const updates = [];
  for (const [key, value] of Object.entries(current)) {
    if (previous[key] !== value && JSON.stringify(previous[key]) !== JSON.stringify(value)) updates.push([key, value]);
  }
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(current, key)) updates.push([key, null]);
  }
  return updates;
}

/** Open under acquireProcessLock(file). One writer owns both files for its entire round. */
export function openSyncCheckpoints(file, identity, freshState) {
  const saved = load(file, true);
  const matches = saved.state && Object.entries(identity).every(([k, v]) => saved.state[k] === v);
  const state = matches ? saved.state : { ...freshState, ...identity };
  let epoch = matches && saved.format === 2 ? state.checkpointEpoch : null;
  let sequence = matches ? saved.sequence : 0;
  let bytes = matches ? saved.bytes : 0;
  let before = { ...state, documents: { ...state.documents }, pending: { ...state.pending } };
  function save(next) {
    const docs = delta(before.documents, next.documents);
    const pending = delta(before.pending, next.pending ?? {});
    if (epoch && !docs.length && !pending.length && before.cursor === next.cursor && before.lastSyncAt === next.lastSyncAt && before.lastError === next.lastError) return;
    const journal = `${file}.journal`;
    if (!epoch || sequence >= MAX_ROWS || bytes >= MAX_BYTES) {
      const newEpoch = randomUUID();
      // Older clients accept only a v1 snapshot. They must never rewrite a
      // journal-backed baseline with a partial view of confirmed changes.
      writeTextFileAtomic(file, `${JSON.stringify({ ...next, ...identity, version: 2, checkpointEpoch: newEpoch })}\n`);
      writeTextFileAtomic(journal, '');
      epoch = newEpoch;
      sequence = 0;
      bytes = 0;
    } else {
      const line = `${JSON.stringify({ epoch, seq: sequence + 1, cursor: next.cursor, lastSyncAt: next.lastSyncAt, lastError: next.lastError, docs, pending })}\n`;
      appendFileSync(journal, line, { mode: 0o600, flush: true });
      sequence++;
      bytes += Buffer.byteLength(line);
    }
    before = { ...next, documents: { ...next.documents }, pending: { ...next.pending } };
  }
  return { state, save };
}
