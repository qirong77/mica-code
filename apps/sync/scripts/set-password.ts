import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { deriveSpaceKeys } from '../../../packages/mica-sync/crypto.js';

try {
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (/[\r\n]/.test(password)) throw new Error('Supply a single password on stdin.');
  const { accountId } = deriveSpaceKeys(password, 'default');
  const directory = resolve(process.env.MICA_SYNC_DATA ?? join(homedir(), '.mica-sync'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'authorized-accounts');
  writeFileSync(file, `${accountId}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Created ${file}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Password setup failed.');
  process.exitCode = 1;
}
