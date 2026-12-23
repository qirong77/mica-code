import type { FtsDrainLimits } from './parts-fts.js';

/** Favor foreground work, but a continuous stream of writes must still make
 * progress on the durable queue. A single SQLite statement is not preemptible. */
export function indexBatch(pending: number, idleMs: number, sinceDrainMs: number, lastCostMs = 0): FtsDrainLimits | undefined {
  // Under continuous traffic preserve the one-job starvation guard.
  if (pending || idleMs < 100) {
    return sinceDrainMs >= 2000 ? { maxJobs: 1, maxBytes: 1024, maxMs: 10 } : undefined;
  }
  // SQLite can spend hundreds of ms on one row/COMMIT. Give the foreground
  // a real interval *after* that batch, then probe with just one job.
  if (lastCostMs >= 100) {
    if (sinceDrainMs < Math.min(1000, lastCostMs)) return undefined;
    return { maxJobs: 1, maxBytes: 1024, maxMs: 10 };
  }
  return idleMs < 500
    ? { maxJobs: 4, maxBytes: 4096, maxMs: 20 }
    : { maxJobs: 16, maxBytes: 8192, maxMs: 35 };
}
