import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyncServer } from '../../apps/sync/server/src/server.js';
import { createSealedSyncClient } from './sealed-client.js';
import { deriveSpaceKeys, sha256Hex } from './crypto.js';

const password = 'sealed-client-test-password';
const machineId = '11111111-2222-4333-8444-555555555555';
const key = 'config.json';
const plaintext = Buffer.from('{"apiKey":"company-machine-secret"}\n');
const keys = deriveSpaceKeys(password, 'default');
const roots: string[] = [];
const servers: ReturnType<typeof createSyncServer>['server'][] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(legacyV2 = false) {
  const root = mkdtempSync(join(tmpdir(), 'mica-sealed-sync-'));
  roots.push(root);
  writeFileSync(join(root, 'authorized-accounts'), `${keys.accountId}\n`);
  const { server } = createSyncServer({ dataDirectory: root, legacyV2 });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { root, url: `http://127.0.0.1:${address.port}` };
}

describe('sealed ordinary document protocol', () => {
  it('never puts the logical document in an HTTP body and round-trips through a separate store', async () => {
    const { url } = await start();
    const bodies: string[] = [];
    const client = createSealedSyncClient({
      serverUrl: url,
      token: keys.token,
      encryptionKey: keys.encryptionKey,
      fetchImpl: async (input, init) => {
        if (init?.body) bodies.push(Buffer.from(init.body as ArrayBuffer).toString('utf8'));
        return fetch(input, init);
      },
    });
    await client.verifyPassword('combined');
    expect(await client.pushDocument({
      key,
      kind: 'config',
      hash: sha256Hex(plaintext),
      size: plaintext.length,
      updatedAt: '2026-01-01T00:00:00Z',
      machineId,
      baseVersion: 0,
      content: plaintext.toString('base64'),
    })).toMatchObject({ ok: true, version: 1, hash: sha256Hex(plaintext) });
    expect(bodies.join('\n')).not.toContain(plaintext.toString('utf8'));
    expect(bodies.join('\n')).not.toContain('company-machine-secret');
    expect(await client.getDocument(key)).toMatchObject({ hash: sha256Hex(plaintext), size: plaintext.length, content: plaintext.toString('base64') });
  });

  it('fails closed against an old v2-only server without probing or falling back to v2', async () => {
    const { url, root } = await start(true);
    const paths: string[] = [];
    const client = createSealedSyncClient({
      serverUrl: url,
      token: keys.token,
      encryptionKey: keys.encryptionKey,
      fetchImpl: async (input, init) => {
        paths.push(new URL(String(input)).pathname);
        return fetch(input, init);
      },
    });
    await expect(client.verifyPassword('combined')).rejects.toThrow(/sealed-v3|加密/);
    expect(paths).not.toContain('/v2/documents');
    expect(paths).not.toContain('/v2/handshake');
    expect(readFileSync(join(root, 'authorized-accounts'), 'utf8')).toContain(keys.accountId);
  });
});
