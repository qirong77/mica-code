import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveMicaHomePath } from './brand.js';
import { writeTextFileAtomic } from './atomicWrite.js';

/**
 * 这个 Mica 数据目录的身份，与同步账号无关。
 *
 * `previousIds` 是同一个数据目录**用过的旧身份**。重装、换数据目录、手工重建
 * `machine.json` 都会换一个新 id，而云端早先的会话文档仍记着旧 id；不记住这段历史，
 * 那些会话就会被当成「另一台电脑」——侧栏多出一种颜色、行上是别人机器的提示，
 * 可它明明就是这台电脑自己写的。字段是可选增量，旧版本读到它只是忽略。
 */
export type MicaMachineIdentity = {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  previousIds?: string[];
};

/**
 * 每次调用都重新解析：`MICA_HOME` 是进程级变量，测试与隔离实例会在同一次导入之后
 * 才设置它，把路径做成导入期常量会让那些进程读写到真实的 `~/.mica`。
 */
export function machineIdentityPath(): string {
  return resolveMicaHomePath('machine.json');
}

function isValid(value: unknown): value is MicaMachineIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<MicaMachineIdentity>;
  return (
    item.version === 1 &&
    isMachineId(item.id) &&
    typeof item.name === 'string' &&
    item.name.trim().length > 0 &&
    typeof item.createdAt === 'string' &&
    item.createdAt.trim().length > 0
  );
}

const MACHINE_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isMachineId(value: unknown): value is string {
  return typeof value === 'string' && MACHINE_ID_PATTERN.test(value);
}

/** 归一化（空白与大小写不该影响归属），形状不对返回 null。 */
export function normalizeMachineIdentityId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return MACHINE_ID_PATTERN.test(id) ? id : null;
}

/** 这台电脑的全部身份：当前 id + 用过的旧 id。判定「是不是本机写的」只认这一份。 */
export function machineSelfIds(identity: MicaMachineIdentity | null | undefined): string[] {
  if (!identity) return [];
  const ids = [identity.id, ...(identity.previousIds ?? [])].map((id) => normalizeMachineIdentityId(id));
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/** 同上，读磁盘上的 `machine.json`；读不到就是空集合（不创建身份）。 */
export function readMachineSelfIds(path = machineIdentityPath()): string[] {
  return machineSelfIds(readMachineIdentity(path));
}

/** Read without creating anything. Machine identity stays out of session data and app settings. */
export function readMachineIdentity(path = machineIdentityPath()): MicaMachineIdentity | null {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isValid(value)) return null;
    // 历史 id 只是提示，形状不对的条目单独丢掉，不能因为一条脏记录就换掉整台机器的身份。
    const previousIds = Array.isArray(value.previousIds)
      ? [...new Set(value.previousIds.filter((id) => isMachineId(id)).map((id) => id.toLowerCase()))].filter(
          (id) => id !== value.id.toLowerCase(),
        )
      : [];
    return { ...value, previousIds };
  } catch {
    return null;
  }
}

/** Raw session edits must use the stored owner even when the submitted JSON omits it. */
export function assertLocalSessionEdit(storedOrigin: unknown, submittedOrigin: unknown): void {
  const owner = normalizeMachineIdentityId(storedOrigin);
  const self = new Set(readMachineSelfIds());
  if (owner && !self.has(owner)) {
    throw new Error('本机只能查看这份同步会话，请在所属电脑的工作区修改。');
  }
  if (normalizeMachineIdentityId(submittedOrigin) !== owner) throw new Error('会话来源机器不能通过修改记录重新指定。');
}

/** Create the identity once, so even sessions made before sync is configured have provenance. */
export function ensureMachineIdentity(path = machineIdentityPath()): MicaMachineIdentity {
  const existing = readMachineIdentity(path);
  if (existing) return existing;
  const identity: MicaMachineIdentity = {
    version: 1,
    id: randomUUID(),
    name: hostname().replace(/\.local$/, '') || 'Mica machine',
    createdAt: new Date().toISOString(),
    previousIds: [],
  };
  // Atomically publish a complete file if absent. Other starters read the same winner.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    try {
      linkSync(temp, path);
      return identity;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readMachineIdentity(path);
      if (!winner) throw new Error('Invalid machine identity; repair machine.json before continuing');
      return winner;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeMachineIdentity(
  value: Pick<MicaMachineIdentity, 'id' | 'name'> &
    Partial<Pick<MicaMachineIdentity, 'createdAt' | 'previousIds'>>,
  path = machineIdentityPath(),
): MicaMachineIdentity {
  if (!isMachineId(value.id)) throw new Error('machine id 无效');
  const id = normalizeMachineIdentityId(value.id)!;
  const before = readMachineIdentity(path);
  // 换 id 时把旧身份记进历史：会话文档带着旧 id，不记下来就会被当成另一台电脑。
  const previousIds = [...machineSelfIds(before), ...(value.previousIds ?? [])]
    .map((item) => normalizeMachineIdentityId(item))
    .filter((item): item is string => Boolean(item) && item !== id);
  const identity: MicaMachineIdentity = {
    version: 1,
    id,
    name: value.name.trim() || hostname().replace(/\.local$/, '') || 'Mica machine',
    createdAt: value.createdAt ?? new Date().toISOString(),
    previousIds: [...new Set(previousIds)],
  };
  writeTextFileAtomic(path, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}
