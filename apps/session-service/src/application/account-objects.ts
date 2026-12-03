import type { SessionRepository } from '../storage/repository.js';
import type { ObjectStore } from '../storage/object-store.js';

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
    return this.exclusive(async () => (this.repo.objectState(hash) === 'live' ? this.files.get(hash) : null));
  }
  async drain() {
    for (const item of this.repo.listObjectDeleteCandidates(256)) {
      await this.files.delete(item.objectHash);
      this.repo.forgetRetired(item.objectHash);
    }
  }
  maintain() {
    return this.exclusive(async () => {
      await this.drain();
      // Abandoned uploads can be re-attached for 24 hours. Dedup re-upload refreshes mtime.
      const orphans = await this.files.listCandidates({
        referencedHashes: this.repo.liveHashes(),
        olderThan: Date.now() - 86_400_000,
        limit: 256,
      });
      for (const file of orphans) {
        await this.files.delete(file.hash);
        this.repo.forgetRetired(file.hash);
      }
    });
  }
}
