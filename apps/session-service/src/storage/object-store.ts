import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readdir, rename, rm, unlink, utimes } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { assertHash, assertUserId, directory, HASH_PATTERN, objectKeyFor } from './paths.js';

export type ObjectInput = Uint8Array | AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
export interface StoredObject {
  hash: string;
  key: string;
  size: number;
  createdAt: number;
}
export interface ObjectStoreStat extends StoredObject {
  modifiedAt: number;
}
export interface ListObjectCandidatesOptions {
  olderThan?: number;
  referencedHashes?: ReadonlySet<string>;
  limit?: number;
}
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export class ObjectStore {
  constructor(
    private readonly root: string,
    readonly userId: string,
  ) {
    assertUserId(userId);
  }
  private dir(segments: string[], create = false) {
    return directory(this.root, ['users', this.userId, ...segments], create);
  }
  private async file(hash: string, create = false) {
    assertHash(hash);
    return join(await this.dir(['objects', hash.slice(0, 2)], create), hash);
  }
  async put(input: ObjectInput): Promise<StoredObject> {
    const tmp = join(await this.dir(['tmp'], true), randomUUID());
    const handle = await open(tmp, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      try {
        for await (const chunk of input instanceof Uint8Array ? [input] : input) {
          if (!(chunk instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array chunk');
          // hash.update / writeFile 都接受 Uint8Array，不必为 20MB 的对象再复制一份 Buffer。
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      const digest = hash.digest('hex');
      const target = await this.file(digest, true);
      const existing = await this.stat(digest);
      if (existing) {
        const now = new Date();
        await utimes(target, now, now);
        return existing;
      }
      // Concurrent uploads to this path have identical contents.
      await rename(tmp, target);
      const info = await this.stat(digest);
      if (!info) throw new Error('Object disappeared during upload');
      return info;
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async get(hash: string): Promise<Uint8Array> {
    const handle = await open(await this.file(hash), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  async stat(hash: string): Promise<ObjectStoreStat | null> {
    try {
      const info = await lstat(await this.file(hash));
      if (!info.isFile()) throw new Error('Invalid stored object');
      return {
        hash,
        key: objectKeyFor(this.userId, hash),
        size: info.size,
        createdAt: info.birthtimeMs || info.mtimeMs,
        modifiedAt: info.mtimeMs,
      };
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  async delete(hash: string): Promise<boolean> {
    try {
      await unlink(await this.file(hash));
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }
  async listCandidates(options: ListObjectCandidatesOptions = {}): Promise<ObjectStoreStat[]> {
    const items: ObjectStoreStat[] = [];
    let shards;
    try {
      shards = await readdir(await this.dir(['objects']), { withFileTypes: true });
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    for (const shard of shards) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      for (const entry of await readdir(await this.dir(['objects', shard.name]), { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !HASH_PATTERN.test(entry.name) ||
          !entry.name.startsWith(shard.name) ||
          options.referencedHashes?.has(entry.name)
        )
          continue;
        const info = await this.stat(entry.name);
        if (info && info.modifiedAt < (options.olderThan ?? Infinity)) items.push(info);
        if (items.length >= (options.limit ?? 1000)) return items;
      }
    }
    return items;
  }
}
