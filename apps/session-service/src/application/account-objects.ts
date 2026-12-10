import type { SessionRepository } from '../storage/repository.js';
import type { ObjectStore } from '../storage/object-store.js';

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// One process owns an account directory. Serialize publish/attach/collection so a
// collector cannot unlink between validating the file and committing a new reference.
export class AccountObjects {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly repo: SessionRepository,
    private readonly files: ObjectStore,
  ) {}
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async stage(bytes: Uint8Array) {
    const object = await this.files.put(bytes);
    this.repo.forgetRetired(object.hash);
    return { ...object };
  }
  put(bytes: Uint8Array) {
    return this.exclusive(() => this.stage(bytes));
  }
  async available(hash: string) {
    return this.repo.objectState(hash) === 'retired' ? null : this.files.stat(hash);
  }
  get(hash: string) {
    // Reads do not need the publish/collect mutex: on POSIX an open file stays
    // alive even if a collector unlinks it. Keeping a slow multi-megabyte
    // object read out of the chain means it can no longer delay checkpoints.
    if (this.repo.objectState(hash) !== 'live') return Promise.resolve(null);
    return this.files.get(hash).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
  }
  private async drainUnlocked(limit: number) {
    const candidates = this.repo.listObjectDeleteCandidates(limit);
    if (candidates.length === 0) return;
    for (const item of candidates) {
      await this.files.delete(item.objectHash);
    }
    // One transaction for the whole batch instead of a commit per object.
    this.repo.forgetRetiredMany(candidates.map((item) => item.objectHash));
  }
  drain(limit = 64) {
    // Deletion must share the publish/attach mutex for the same hash. Otherwise
    // a deduplicated re-upload can publish the file between candidate lookup
    // and unlink, and the next checkpoint sees a live reference to a missing file.
    return this.exclusive(() => this.drainUnlocked(limit));
  }
  async maintain() {
    await this.drain(64);
    // Abandoned uploads can be re-attached for 24 hours. Dedup re-upload refreshes mtime.
    // Scan outside the mutex: a cold readdir/stat over tens of thousands of
    // objects must not hold up every checkpoint while it walks the shards.
    const orphans = await this.files.listCandidates({
      referencedHashes: this.repo.liveHashes(),
      olderThan: Date.now() - 86_400_000,
      limit: 64,
    });
    if (orphans.length === 0) return;
    await this.exclusive(async () => {
      // Re-check under the mutex: an object may have been attached while the
      // scan ran. Only delete files that are still not live.
      const forgotten: string[] = [];
      for (const file of orphans) {
        if (this.repo.objectState(file.hash) === 'live') continue;
        await this.files.delete(file.hash);
        forgotten.push(file.hash);
      }
      if (forgotten.length > 0) this.repo.forgetRetiredMany(forgotten);
    });
  }
}
