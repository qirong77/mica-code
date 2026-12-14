import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CloudTurnLease, type CloudSessionClient } from './cloudSession.js';
import { readCloudLiveTurn } from './cloudLiveTurn.js';

it.skipIf(process.platform === 'win32')('only serves the active cloud turn in memory and closes with its lease', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mt-'));
  vi.stubEnv('MICA_HOME', home);
  const client = { release: vi.fn() } as unknown as CloudSessionClient;
  const lease = new CloudTurnLease('child', 'private-lease', client, 'owner', 30000, true);
  try {
    const preview = { text: 'draft', activity: [], baseRevision: 1, savedRevision: 2 };
    lease.publishLive(preview);
    expect(await readCloudLiveTurn('child')).toBeNull();
    lease.turnId = 'turn';
    lease.publishLive(preview);
    await vi.waitFor(async () => {
      expect(await readCloudLiveTurn('child')).toEqual({ turn: 'turn', sequence: 1, preview });
    });
    expect(await readCloudLiveTurn('other')).toBeNull();
    expect(readdirSync(home)).toEqual(['live']);
    lease.failure = Error('lost');
    expect(await readCloudLiveTurn('child')).toBeNull();
    await lease.release();
    expect(await readCloudLiveTurn('child')).toBeNull();
  } finally {
    await lease.release();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
