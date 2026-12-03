import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Keep fixtures usable from Vitest's Node worker as well as Bun children. The
// production localSettings adapter currently exposes Bun's query API, while
// node:sqlite uses prepare(). Both runtimes read this same file format.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };

export function seedLocalSettings(home: string, documents: Record<string, unknown>): void {
  const path = join(home, 'settings.sqlite3');
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  const now = Date.now();
  const insert = db.prepare('INSERT INTO settings (key, value_json, revision, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, revision=settings.revision+1, updated_at=excluded.updated_at');
  for (const [key, value] of Object.entries(documents)) insert.run(key, JSON.stringify(value), now);
  db.close();
}

export function readLocalConfig(home: string): any {
  const db = new DatabaseSync(join(home, 'settings.sqlite3'));
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get('config');
  db.close();
  return row ? JSON.parse(row.value_json) : null;
}

export function writeLocalConfig(home: string, config: unknown): void {
  seedLocalSettings(home, { config });
}

/** Local CLI test children must not inherit the developer's cloud endpoint. */
export function localCliEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  delete env.MICA_SESSION_SERVICE_URL;
  delete env.MICA_SESSION_SERVICE_TOKEN;
  return env;
}

export async function putCloudConfig(url: string, token: string, config: unknown): Promise<void> {
  const headers = { authorization: `Bearer ${token}` };
  const get = await fetch(`${url}/v1/settings/config`, { headers });
  const current = await get.json() as { ok: boolean; data?: { revision: number } };
  if (!get.ok || !current.ok) throw new Error(`GET settings/config failed: ${get.status}`);
  const put = await fetch(`${url}/v1/settings/config`, {
    method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: current.data?.revision ?? 0, value: config }),
  });
  const body = await put.json();
  if (!put.ok || !body.ok) throw new Error(`PUT settings/config failed: ${put.status} ${JSON.stringify(body)}`);
}
