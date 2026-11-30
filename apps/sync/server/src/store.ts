import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { SyncChange, SyncDocumentRecord } from '@packages/mica-sync/types.js';

export type MachineRecord = {
  id: string;
  name: string;
  platform: string;
  /** 这台电脑用过的旧身份：重装/换数据目录后它们会被并入当前记录，不再各算一台。 */
  previousIds?: string[];
  firstSeenAt: string;
  lastSeenAt: string;
};

export type DocumentHeader = Omit<SyncDocumentRecord, 'content'> & { proof?: string };
export type PutInput = Omit<DocumentHeader, 'version'> & { baseVersion: number; bytes?: Buffer };
export type PutOutcome =
  | { ok: true; version: number; hash: string }
  | { ok: false; conflict: true; current: DocumentHeader | null };
export const DEFAULT_MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;

/** Local backend uses the same account format and publication journal as Store. */
export function createFileObjects(directory: string) {
  return {
    async read(key: string) {
      try {
        return await readFile(join(directory, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async write(key: string, bytes: Buffer) {
      const path = join(directory, key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.partial`;
      try {
        await writeFile(temp, bytes, { mode: 0o600 });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    },
    async remove(key: string) {
      await rm(join(directory, key), { force: true });
    },
    async list(prefix: string) {
      try {
        const keys = await readdir(join(directory, prefix), { recursive: true, withFileTypes: true });
        return keys
          .filter((entry) => entry.isFile() && !entry.name.endsWith('.partial'))
          .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
  };
}

export function documentId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function makeRecord(input: PutInput, version: number): DocumentHeader {
  const { key, kind, hash, size, updatedAt, machineId, proof } = input;
  return { key, kind, hash, size, updatedAt, version, machineId, ...(input.deleted ? { deleted: true } : {}), ...(proof ? { proof } : {}) };
}

export function makeChange(cursor: number, record: DocumentHeader): SyncChange {
  const { key, kind, hash, version, updatedAt, machineId } = record;
  return { cursor, key, kind, hash, version, updatedAt, machineId, deleted: record.deleted === true, ...(record.proof ? { proof: record.proof } : {}) };
}
