import { join, resolve } from 'node:path';

/**
 * 记忆只有两类：
 *
 * - `profile`：用户的稳定、泛化偏好；
 * - `directory`：用户经常工作的目录，以及每个目录的大致用途。
 *
 * 项目结构、命令、坑点、架构决定等不属于记忆；它们应该留在仓库的 Agent.md / AGENTS.md。
 */
export type MemoryScope = { kind: 'profile' } | { kind: 'directory' };

export type MemoryContext = {
  cwd: string | null;
};

export function resolveMemoryContext(_memoryRoot: string, cwd: string | null | undefined): MemoryContext {
  const normalized = typeof cwd === 'string' && cwd.trim() ? resolve(cwd.trim()) : null;
  return { cwd: normalized };
}

/** 两层都是全局用户背景；目录清单不是某个仓库的项目记忆。 */
export function contextScopes(_context: MemoryContext): MemoryScope[] {
  return [{ kind: 'profile' }, { kind: 'directory' }];
}

export function scopeKey(scope: MemoryScope): string {
  return scope.kind;
}

export function describeScope(scope: MemoryScope): string {
  return scope.kind === 'profile' ? '用户偏好' : '常用目录';
}

export function scopeTitle(scope: MemoryScope): string {
  return scope.kind === 'profile' ? '用户偏好' : '常用目录';
}

export function scopeFile(memoryRoot: string, scope: MemoryScope): string {
  return join(memoryRoot, scope.kind === 'profile' ? 'PROFILE.md' : 'DIRECTORIES.md');
}

export function scopeLabel(memoryRoot: string, scope: MemoryScope): string {
  return scopeFile(memoryRoot, scope).slice(memoryRoot.length + 1);
}
