import { lstat, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const HASH_PATTERN = /^[a-f0-9]{64}$/;
export function assertHash(hash: string): void {
  if (typeof hash !== 'string' || !HASH_PATTERN.test(hash)) throw new TypeError('Invalid SHA-256 hash');
}
export function assertUserId(userId: string): void {
  // One canonical spelling on case-insensitive filesystems, too.
  if (typeof userId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(userId)) throw new TypeError('Invalid userId');
}
export function objectKeyFor(userId: string, hash: string): string {
  assertUserId(userId);
  assertHash(hash);
  return `users/${userId}/objects/${hash.slice(0, 2)}/${hash}`;
}

// dataRoot is service-owned; never follow symlinks in its tenant subdirectories.
export async function directory(root: string, components: string[], create: boolean): Promise<string> {
  let path = resolve(root);
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  for (const component of components) {
    path = join(path, component);
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid storage directory');
  }
  return path;
}
