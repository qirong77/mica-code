import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { resolveMicaHomePath } from './brand.js';
import { writeTextFileAtomic } from './atomicWrite.js';

/** Stable identity of this Mica data directory, independent from a sync account. */
export type MicaMachineIdentity = {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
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
    typeof item.id === 'string' &&
    /^[0-9a-f-]{36}$/i.test(item.id) &&
    typeof item.name === 'string' &&
    item.name.trim().length > 0 &&
    typeof item.createdAt === 'string' &&
    item.createdAt.trim().length > 0
  );
}

/** Read without creating anything. Machine-local files must never be cloud-synced. */
export function readMachineIdentity(path = machineIdentityPath()): MicaMachineIdentity | null {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isValid(value) ? value : null;
  } catch {
    return null;
  }
}

/** Raw session edits must use the stored owner even when the submitted JSON omits it. */
export function assertLocalSessionEdit(storedOrigin: unknown, submittedOrigin: unknown): void {
  const normalize = (value: unknown) => {
    const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : '';
  };
  const owner = normalize(storedOrigin);
  if (owner && owner !== normalize(readMachineIdentity()?.id)) {
    throw new Error('本机只能查看这份同步会话，请在所属电脑的工作区修改。');
  }
  if (normalize(submittedOrigin) !== owner) throw new Error('会话来源机器不能通过修改记录重新指定。');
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
  };
  writeTextFileAtomic(path, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}

export function writeMachineIdentity(
  value: Pick<MicaMachineIdentity, 'id' | 'name'> & Partial<Pick<MicaMachineIdentity, 'createdAt'>>,
  path = machineIdentityPath(),
): MicaMachineIdentity {
  if (!/^[0-9a-f-]{36}$/i.test(value.id)) throw new Error('machine id 无效');
  const identity: MicaMachineIdentity = {
    version: 1,
    id: value.id,
    name: value.name.trim() || hostname().replace(/\.local$/, '') || 'Mica machine',
    createdAt: value.createdAt ?? new Date().toISOString(),
  };
  writeTextFileAtomic(path, `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}
