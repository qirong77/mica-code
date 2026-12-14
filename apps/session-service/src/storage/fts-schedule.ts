import type { FtsDrainLimits } from './parts-fts.js';

/** Favor foreground work, but a continuous stream of writes must still make
 * progress on the durable queue. A single SQLite statement is not preemptible. */
export function indexBatch(pending: number, idleMs: number, sinceDrainMs: number): FtsDrainLimits | undefined {
  if (pending || idleMs < 100) {
    return sinceDrainMs >= 2000 ? { maxJobs: 1, maxBytes: 1024, maxMs: 10 } : undefined;
  }
  return idleMs < 500
    ? { maxJobs: 4, maxBytes: 4096, maxMs: 20 }
    : { maxJobs: 16, maxBytes: 8192, maxMs: 35 };
}
