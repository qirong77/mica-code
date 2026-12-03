#!/usr/bin/env bun
/**
 * 把旧形态的会话（`~/.mica/sessions/<id>.json`）导进新的 SQLite 存储。
 *
 * 只读旧目录、只写新库：旧应用可以照常开着。目标库默认是本地模式那一个
 * （`~/.mica-sqlite/session.sqlite3`），`sessions` 行放侧栏摘要，`session_snapshots`
 * 放整份会话——和现在新建的会话完全同形，导入完就是普通会话。
 *
 * 重复跑是安全的：库里已有更新的版本就跳过；`--force` 才覆盖。
 * 旧会话里没跑完的轮次（`running`）落库时改成 `aborted`，并清掉还在进行中的
 * 运行态（activeTurn / activeThinking / awaitingInput），否则侧栏会永远转圈、
 * 或者亮着一个早就不存在的问题。
 *
 * 用法：
 *   bun scripts/import-legacy-sessions.ts                       # dry-run 之外的默认执行
 *   bun scripts/import-legacy-sessions.ts --dry-run              # 只统计，不写库
 *   bun scripts/import-legacy-sessions.ts --from ~/.mica/sessions --to ~/.mica-sqlite/session.sqlite3
 *   bun scripts/import-legacy-sessions.ts --force                # 覆盖库里已有的同 id 会话
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { openLocalSessionDatabase, localSessionDatabasePath, statement } from '@packages/mica-session/localSqliteStore.js';
import { parsePersistedSession, SessionStore, type PersistedSession } from '@packages/mica-session/sessionStore.js';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const value = (name: string, fallback: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
};

const from = resolve(value('from', join(homedir(), '.mica', 'sessions')));
const to = resolve(value('to', localSessionDatabasePath(resolveMicaHome())));
const dryRun = flag('dry-run');
const force = flag('force');

const started = Date.now();
const files = readdirSync(from)
  .filter((name) => name.endsWith('.json'))
  .sort();

if (files.length === 0) {
  console.error(`没有找到旧会话：${from}`);
  process.exit(2);
}

const store = dryRun ? null : new SessionStore(to);
const database = openLocalSessionDatabase(to, true);
const existingUpdatedAt = (id: string): string | null => {
  const row = statement(database, 'SELECT updated_at FROM sessions WHERE id = ?').get(id);
  return row ? String(row.updated_at) : null;
};

let imported = 0;
let alreadyNewer = 0;
let invalid = 0;
let zeroClock = 0;
let abortedRunning = 0;
let bytes = 0;
const rejects: string[] = [];

for (const [index, name] of files.entries()) {
  let session: PersistedSession | null = null;
  try {
    session = parsePersistedSession(JSON.parse(readFileSync(join(from, name), 'utf8')));
  } catch {
    session = null;
  }
  if (!session) {
    invalid++;
    rejects.push(name);
    continue;
  }
  // 时钟为 0 的是历史测试夹具（`v1-session.json` 之类），不是真会话。
  if (Date.parse(session.updatedAt) <= 0) {
    zeroClock++;
    continue;
  }
  const current = existingUpdatedAt(session.id);
  if (current !== null && !force && current >= session.updatedAt) {
    alreadyNewer++;
    continue;
  }
  if (session.turnState === 'running') {
    session = {
      ...session,
      turnState: 'aborted',
      awaitingInput: undefined,
      snapshot: { ...session.snapshot, activeTurn: undefined, activeThinking: undefined },
    };
    abortedRunning++;
  }
  bytes += statSync(join(from, name)).size;
  if (!dryRun) store!.save(session);
  imported++;
  if ((index + 1) % 200 === 0) console.log(`  … 已处理 ${index + 1}/${files.length}`);
}

const summary = {
  from,
  to,
  dryRun,
  files: files.length,
  导入: imported,
  已是新版: alreadyNewer,
  无效: invalid,
  时钟为0跳过: zeroClock,
  未完成轮次改为aborted: abortedRunning,
  字节: bytes,
  耗时秒: Math.round((Date.now() - started) / 100) / 10,
};
console.log(JSON.stringify(summary, null, 2));
if (rejects.length > 0) {
  console.log(`无效文件示例：${rejects.slice(0, 5).join(', ')}${rejects.length > 5 ? ' …' : ''}`);
}

const total = statement(database, 'SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes),0) AS bytes FROM sessions').get() as {
  n: number;
  bytes: number;
};
console.log(`目标库：${total.n} 条会话 / ${(Number(total.bytes) / 1024 / 1024).toFixed(1)} MB`);
