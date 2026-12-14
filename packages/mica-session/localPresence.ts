import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';
import { isProcessAlive } from './sessionStore.js';

/**
 * 本机正在执行的会话轮次（「在场记录」）。
 *
 * 谁在跑、在哪个目录跑，是本机会话宿主自己的事实，所以由**持有这一轮租约的进程自己登记**，
 * 不靠外部猜（不解析进程命令行），也不查询云端：本地与云模式走同一条路——云模式下本地
 * session 库不可用，这份记录仍写在 `$MICA_HOME/live/peers/`。
 *
 * 一条记录 = 一个进程正在写的一轮；释放租约时删除。进程崩溃留下的文件按 pid 存活判定丢弃。
 * `mica peers` 命令与 `session_peers` 工具读的是同一份记录。
 */
export type LocalSessionPresence = {
  sessionId: string;
  pid: number;
  /** 这一轮的工作目录（宿主进程 chdir 后的实际目录）。 */
  cwd?: string;
  title?: string;
  role?: string;
  model?: string;
  /** 本轮开始时间（ISO）。 */
  startedAt: string;
  updatedAt: string;
};

export type RegisterLocalSessionPresenceInput = {
  sessionId: string;
  pid?: number;
  cwd?: string;
  title?: string;
  role?: string;
  model?: string;
  startedAt?: string;
  /** 测试或隔离实例用的目录覆盖。 */
  directory?: string;
};

export type ListLocalSessionPresenceOptions = {
  /** 测试或隔离实例用的目录覆盖。 */
  directory?: string;
  isAlive?: (pid: number) => boolean;
};

type StoredPresence = LocalSessionPresence & { version: 1; token: string };

const PRESENCE_DIRECTORY = ['live', 'peers'] as const;

export function localPresenceDirectory(): string {
  return resolveMicaHomePath(...PRESENCE_DIRECTORY);
}

function presenceFile(directory: string, sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
  return join(directory, `${key}.json`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseStoredPresence(raw: string): StoredPresence | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.version !== 1) return null;
  const sessionId = optionalString(value.sessionId);
  const token = optionalString(value.token);
  const startedAt = optionalString(value.startedAt);
  const updatedAt = optionalString(value.updatedAt);
  const pid = typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 ? value.pid : 0;
  if (!sessionId || !token || !startedAt || !updatedAt || pid === 0) return null;
  return {
    version: 1,
    token,
    sessionId,
    pid,
    startedAt,
    updatedAt,
    ...(optionalString(value.cwd) ? { cwd: optionalString(value.cwd) } : {}),
    ...(optionalString(value.title) ? { title: optionalString(value.title) } : {}),
    ...(optionalString(value.role) ? { role: optionalString(value.role) } : {}),
    ...(optionalString(value.model) ? { model: optionalString(value.model) } : {}),
  };
}

/**
 * 登记「本进程正在跑这条会话的这一轮」，返回清除函数。
 *
 * 失败不抛：在场记录只是并发提示的辅助信息，写不进去不能影响一轮的执行。
 * 清除函数按 token 核对——同一会话的下一轮已经登记时不会把新那条删掉。
 */
export function registerLocalSessionPresence(input: RegisterLocalSessionPresenceInput): () => void {
  const sessionId = input.sessionId.trim();
  if (!sessionId) return () => undefined;
  const directory = input.directory ?? localPresenceDirectory();
  const file = presenceFile(directory, sessionId);
  const now = new Date().toISOString();
  const stored: StoredPresence = {
    version: 1,
    token: randomUUID(),
    sessionId,
    pid: input.pid ?? process.pid,
    startedAt: input.startedAt ?? now,
    updatedAt: now,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.model ? { model: input.model } : {}),
  };
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      const current = parseStoredPresence(readFileSync(file, 'utf8'));
      if (current?.token !== stored.token) return;
      unlinkSync(file);
    } catch {
      // 已经不在了（或从未写成）：清除是幂等的。
    }
  };
}

/** 本机正在执行的会话轮次；持有进程已退出的残留记录顺手清掉。 */
export function listLocalSessionPresence(options: ListLocalSessionPresenceOptions = {}): LocalSessionPresence[] {
  const directory = options.directory ?? localPresenceDirectory();
  const isAlive = options.isAlive ?? isProcessAlive;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const presence: LocalSessionPresence[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(directory, name);
    let stored: StoredPresence | null;
    try {
      stored = parseStoredPresence(readFileSync(file, 'utf8'));
    } catch {
      stored = null;
    }
    if (!stored) continue;
    if (!isAlive(stored.pid)) {
      // 持有进程已退出（崩溃或被杀）：残留文件不代表有人在跑。
      try {
        unlinkSync(file);
      } catch {
        /* best effort */
      }
      continue;
    }
    const { version: _version, token: _token, ...entry } = stored;
    presence.push(entry);
  }
  return presence.sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.sessionId.localeCompare(right.sessionId));
}
