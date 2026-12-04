import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { writeTextFileAtomic } from './atomicWrite.js';
import { resolveMicaHome } from './brand.js';

/**
 * 工作区（workspace）＝ 一组目录 + 一段默认 prompt。
 *
 * 这是**本机**的概念：目录路径只在这台机器上有意义，所以它和配置/会话不同，不进
 * Session Service，而是落在 `$MICA_HOME/workspaces.json`，桌面端与 CLI 读同一份。
 *
 * 与会话的绑定关系只有一条：**主目录（`paths[0]`）就是会话的 cwd**。选一个工作区
 * 开会话，会话的工作目录就是它的主目录；反过来，一条会话的 cwd 落在某个工作区的主
 * 目录上，它就按那个工作区运行（提示词里列出全部路径、按开关决定读不读 AGENT.md）。
 * 因此不需要往会话快照里加字段，也就不用动本地/云端两套会话 schema。
 *
 * `prompt` 是「插入输入框的默认提示词」，不是系统提示词：选了工作区（或新建会话）
 * 时把它放进输入框，发不发、怎么改由用户决定。
 */
export type Workspace = {
  id: string;
  name: string;
  /** 第一个是主目录；至少一个，去重后按用户顺序保留。 */
  paths: string[];
  /** 默认 prompt；空串表示没有。 */
  prompt: string;
  /** 是否读取这些目录里的 AGENT.md / AGENTS.md。默认不读。 */
  readProjectInstructions: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceInput = {
  id?: string;
  name?: string;
  paths?: unknown;
  prompt?: unknown;
  readProjectInstructions?: unknown;
};

export const WORKSPACE_FILE_VERSION = 1;
/** 一个工作区最多挂这么多目录：再多也不是「一个项目」，只是把整个磁盘塞进来。 */
export const WORKSPACE_MAX_PATHS = 12;
export const WORKSPACE_NAME_MAX = 60;
export const WORKSPACE_PROMPT_MAX = 20_000;

export class WorkspaceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceInputError';
  }
}

/** 文件坏了就如实报错：静默当成空表会让下一次保存把用户的工作区整份覆盖掉。 */
export class WorkspacesFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspacesFileError';
  }
}

export function workspacesFilePath(home = resolveMicaHome()): string {
  return resolve(home, 'workspaces.json');
}

/** 目录归一：去首尾空白与末尾分隔符（根目录除外）。比较与去重都用它。 */
export function normalizeWorkspacePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped || trimmed;
}

/** 主目录：会话 cwd 与它相等时，这条会话就在这个工作区里。 */
export function workspacePrimaryPath(workspace: Workspace | null | undefined): string {
  return normalizeWorkspacePath(workspace?.paths?.[0]);
}

/**
 * 比较用的路径：存在时解析符号链接，不存在时保持原样。
 *
 * CLI 里的 `process.cwd()` 是**物理**路径（`/private/var/…`），而用户存下来的可能是
 * 逻辑路径（`/var/…`，macOS 的 `/tmp` 同理）。只按字符串比会让这条会话在提示词里丢掉
 * 工作区，界面上却明明显示着它，所以比之前先各自归一一次。
 */
function comparisonPath(path: string): string {
  if (!path) return '';
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function sameDirectory(left: string, right: string): boolean {
  if (left === right) return true;
  return comparisonPath(left) === comparisonPath(right);
}

function normalizePaths(value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const item of list) {
    const path = normalizeWorkspacePath(item);
    if (!path) continue;
    if (!isAbsolute(path)) {
      throw new WorkspaceInputError(`目录必须是绝对路径：${path}`);
    }
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  if (paths.length === 0) throw new WorkspaceInputError('至少需要一个目录');
  if (paths.length > WORKSPACE_MAX_PATHS) {
    throw new WorkspaceInputError(`一个工作区最多 ${WORKSPACE_MAX_PATHS} 个目录`);
  }
  return paths;
}

function normalizePrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  const prompt = value.trim();
  if (prompt.length > WORKSPACE_PROMPT_MAX) {
    throw new WorkspaceInputError(`默认 prompt 最多 ${WORKSPACE_PROMPT_MAX} 个字符`);
  }
  return prompt;
}

function normalizeName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new WorkspaceInputError('工作区需要一个名字');
  if (name.length > WORKSPACE_NAME_MAX) {
    throw new WorkspaceInputError(`名字最多 ${WORKSPACE_NAME_MAX} 个字符`);
  }
  return name;
}

function newId(now: Date): string {
  const stamp = now.getTime().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `ws_${stamp}_${random}`;
}

export function normalizeWorkspaceInput(
  input: WorkspaceInput,
  { now = new Date(), existing }: { now?: Date; existing?: Workspace | null } = {},
): Workspace {
  const source = input && typeof input === 'object' ? input : {};
  const id = typeof source.id === 'string' && source.id.trim() ? source.id.trim() : (existing?.id ?? newId(now));
  const timestamp = now.toISOString();
  return {
    id,
    name: normalizeName(source.name),
    paths: normalizePaths(source.paths),
    prompt: normalizePrompt(source.prompt),
    // 默认不读 AGENT.md：工作区是「用我给的 prompt」，不是「用目录里那份规则」。
    readProjectInstructions: source.readProjectInstructions === true,
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
}

/** 读条目时只丢坏的那条，不连累整份文件；整份文件坏掉才抛错。 */
function sanitizeStoredWorkspace(value: unknown): Workspace | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id.trim()) return null;
  try {
    const normalized = normalizeWorkspaceInput(
      {
        id: record.id,
        name: typeof record.name === 'string' ? record.name : '',
        paths: record.paths,
        prompt: typeof record.prompt === 'string' ? record.prompt : '',
        readProjectInstructions: record.readProjectInstructions,
      },
      { existing: null },
    );
    return {
      ...normalized,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : normalized.createdAt,
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : normalized.updatedAt,
    };
  } catch {
    return null;
  }
}

export function readWorkspaces(home = resolveMicaHome()): Workspace[] {
  const file = workspacesFilePath(home);
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (error) {
    throw new WorkspacesFileError(
      `工作区配置无法解析（${file}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const list = (parsed as { workspaces?: unknown })?.workspaces;
  if (!Array.isArray(list)) {
    throw new WorkspacesFileError(`工作区配置缺少 workspaces 数组（${file}）`);
  }
  const workspaces: Workspace[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const workspace = sanitizeStoredWorkspace(item);
    if (!workspace || seen.has(workspace.id)) continue;
    seen.add(workspace.id);
    workspaces.push(workspace);
  }
  return workspaces;
}

export function writeWorkspaces(workspaces: Workspace[], home = resolveMicaHome()): void {
  const document = {
    version: WORKSPACE_FILE_VERSION,
    workspaces: workspaces.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      paths: workspace.paths,
      prompt: workspace.prompt,
      readProjectInstructions: workspace.readProjectInstructions,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    })),
  };
  writeTextFileAtomic(workspacesFilePath(home), `${JSON.stringify(document, null, 2)}\n`);
}

/**
 * 新建或更新一个工作区，返回保存后的整份清单。
 *
 * 主目录必须唯一：会话靠 cwd 绑定工作区，两个工作区抢同一个主目录时「这条会话属于
 * 哪一个」就没有答案了。名字可以重，主目录不行。
 */
export function saveWorkspace(
  input: WorkspaceInput,
  home = resolveMicaHome(),
): { workspace: Workspace; workspaces: Workspace[] } {
  const list = readWorkspaces(home);
  const id = typeof input?.id === 'string' && input.id.trim() ? input.id.trim() : '';
  const existing = id ? (list.find((workspace) => workspace.id === id) ?? null) : null;
  if (id && !existing) throw new WorkspaceInputError('这个工作区已经不存在了，请刷新后重试');
  const workspace = normalizeWorkspaceInput(input, { existing });
  const primary = workspacePrimaryPath(workspace);
  const conflict = list.find((item) => item.id !== workspace.id && sameDirectory(workspacePrimaryPath(item), primary));
  if (conflict) {
    throw new WorkspaceInputError(`主目录已被工作区「${conflict.name}」使用`);
  }
  const workspaces = existing
    ? list.map((item) => (item.id === workspace.id ? workspace : item))
    : [...list, workspace];
  writeWorkspaces(workspaces, home);
  return { workspace, workspaces };
}

/** 这条 cwd 落在哪个工作区里（按主目录判定，见文件头的绑定规则）。 */
export function workspaceForCwd(
  workspaces: Workspace[] | null | undefined,
  cwd: string | null | undefined,
): Workspace | null {
  const target = normalizeWorkspacePath(cwd);
  if (!target) return null;
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (sameDirectory(workspacePrimaryPath(workspace), target)) return workspace;
  }
  return null;
}
