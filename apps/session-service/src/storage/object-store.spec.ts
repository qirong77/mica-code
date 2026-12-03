import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ObjectStore, objectKeyFor } from './index';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function store(): Promise<ObjectStore> {
  const root = await mkdtemp(join(tmpdir(), 'mica-object-store-'));
  roots.push(root);
  return new ObjectStore(root, 'user-1');
}

describe('plain object store', () => {
  it('hashes content and writes the prescribed key atomically', async () => {
    const objects = await store();
    const payload = new TextEncoder().encode('hello object');
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const stored = await objects.put(payload);
    expect(stored.hash).toBe(expectedHash);
    expect(stored.key).toBe(objectKeyFor('user-1', expectedHash));
    expect(await objects.get(expectedHash)).toEqual(payload);
    expect((await objects.stat(expectedHash))?.size).toBe(payload.byteLength);
  });

  it('deduplicates repeated uploads and supports stream-like chunks', async () => {
    const objects = await store();
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
    const first = await objects.put(
      (async function* () {
        yield chunks[0]!;
        yield chunks[1]!;
      })(),
    );
    const second = await objects.put(new Uint8Array([1, 2, 3, 4]));
    expect(second.hash).toBe(first.hash);
    expect((await objects.listCandidates()).length).toBe(1);
    expect(await objects.delete(first.hash)).toBe(true);
    expect(await objects.delete(first.hash)).toBe(false);
  });

  it('rejects traversal and invalid client-selected hashes', async () => {
    const objects = await store();
    expect(() => objectKeyFor('..', 'a'.repeat(64))).toThrow();
    expect(() => objectKeyFor('user-1', '../' + 'a'.repeat(62))).toThrow();
    await expect(objects.stat('../secret')).rejects.toThrow();
  });
});
