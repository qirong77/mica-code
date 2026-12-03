import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { applyMigrations } from './schema.js';
import { SqliteRepository, type SessionRepository } from './repository.js';
import { assertUserId, directory } from './paths.js';
import { SqlitePluginDataRepository, type PluginDataRepository } from './plugin-data.js';
import { SqliteSettingsRepository } from './settings.js';
import { SqliteMachineRepository } from './machines.js';
import type { MachineRepository, SettingsRepository } from '../application/ports.js';

export interface SessionDatabase {
  readonly userId: string;
  readonly path: string;
  readonly sessions: SessionRepository;
  readonly pluginData: PluginDataRepository;
  readonly settings: SettingsRepository;
  readonly machines: MachineRepository;
  close(): void;
}

export async function openUserDatabase(dataRoot: string, userId: string): Promise<SessionDatabase> {
  assertUserId(userId);
  const path = join(await directory(dataRoot, ['users', userId], true), 'session.sqlite3');
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
    applyMigrations(sqlite);
    return {
      userId,
      path,
      sessions: new SqliteRepository(sqlite, userId),
      pluginData: new SqlitePluginDataRepository(sqlite, userId),
      settings: new SqliteSettingsRepository(sqlite, userId),
      machines: new SqliteMachineRepository(sqlite),
      close: () => sqlite.close(),
    };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
