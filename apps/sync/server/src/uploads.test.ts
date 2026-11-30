import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUploadManager } from './uploads.js';

describe('upload manager', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'mica-uploads-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const base = {
    key: 'sessions/abc.json',
    kind: 'session' as const,
    hash: 'a'.repeat(64),
    size: 6,
    partBytes: 2,
    updatedAt: '2026-11-29T00:00:00.000Z',
    machineId: '11111111-1111-1111-1111-111111111111',
    baseVersion: 0,
  };

  it('拼回原始顺序', () => {
    const manager = createUploadManager({ directory });
    const { uploadId } = manager.begin('acct', { ...base, parts: 3 });
    manager.appendPart('acct', uploadId, 2, Buffer.from('CC'));
    manager.appendPart('acct', uploadId, 0, Buffer.from('AA'));
    manager.appendPart('acct', uploadId, 1, Buffer.from('BB'));
    const collected = manager.collect('acct', uploadId);
    expect(collected?.ok).toBe(true);
    if (!collected || !collected.ok) throw new Error('unreachable');
    expect(collected.bytes.toString()).toBe('AABBCC');
  });

  it('重启后报告缺片序号', () => {
    const manager = createUploadManager({ directory });
    const { uploadId } = manager.begin('acct', { ...base, parts: 3 });
    manager.appendPart('acct', uploadId, 0, Buffer.from('AA'));
    manager.appendPart('acct', uploadId, 2, Buffer.from('CC'));
    const restarted = createUploadManager({ directory });
    expect(restarted.begin('acct', { ...base, parts: 3 })).toEqual({ uploadId, parts: 3, missing: [1] });
    const collected = restarted.collect('acct', uploadId);
    expect(collected?.ok).toBe(false);
    if (!collected || collected.ok) throw new Error('unreachable');
    expect(collected.missing).toEqual([1]);
  });

  it('拒绝跨账号读取', () => {
    const manager = createUploadManager({ directory });
    const { uploadId } = manager.begin('acct-a', { ...base, parts: 1 });
    expect(manager.readMeta('acct-b', uploadId)).toBeNull();
    expect(manager.collect('acct-b', uploadId)).toBeNull();
  });

  it('拒绝越界序号', () => {
    const manager = createUploadManager({ directory });
    const { uploadId } = manager.begin('acct', { ...base, parts: 2 });
    expect(() => manager.appendPart('acct', uploadId, 2, Buffer.from('X'))).toThrow(/超出范围/);
    expect(() => manager.appendPart('acct', uploadId, -1, Buffer.from('X'))).toThrow(/超出范围/);
  });

  it('清理超时上传，保留新鲜上传', () => {
    // 两份上传在同一个目录里，只是创建时间不同；sweep 用同一把尺子量它们。
    const early = createUploadManager({ directory, now: () => new Date('2026-11-29T10:00:00.000Z') });
    const stale = early.begin('acct', { ...base, parts: 1 });
    const late = createUploadManager({ directory, now: () => new Date('2026-11-29T11:59:30.000Z') });
    const kept = late.begin('acct', { ...base, baseVersion: 1, parts: 1 });
    const sweeper = createUploadManager({ directory, ttlMs: 60_000, now: () => new Date('2026-11-29T12:00:00.000Z') });
    expect(sweeper.sweep()).toBe(1);
    expect(sweeper.readMeta('acct', stale.uploadId)).toBeNull();
    expect(sweeper.readMeta('acct', kept.uploadId)).not.toBeNull();
  });
});
