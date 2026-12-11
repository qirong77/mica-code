/**
 * 「收藏的 Git 比较」的纯逻辑。
 *
 * 一份收藏就是一次保存下来的比较：**仓库 + 要比的一侧（head）+ 目标分支（base）**。
 * `head` 为空表示比工作区（编辑器平时那种「工作区相对基线」），`base` 为空表示让宿主
 * 自己挑基线（origin/HEAD → main → master）。加上可选的标签（PR 名、需求名）与来源
 * （谁写的：`user`，或第三方脚本的 `job:<slug>`），就成了「一键切回这份 PR」的入口。
 *
 * 数据落在 `$MICA_HOME/git-compare-pins.json`（见 `apps/desktop/src/host/git-compare-pins.js`），
 * 第三方脚本可以直接写这个文件，也可以走运行时的 `git:compare-pins` 接口——两条路读写的
 * 是同一份文档，校验、去重与排序都只在这里做一遍，宿主和页面不各写一份。
 */

export type GitComparePin = {
  /** 由「仓库 + 两侧 ref」派生，同一份比较重复收藏只更新时间与标签。 */
  id: string;
  /** 仓库根目录（绝对路径）。 */
  repository: string;
  /** 要比的一侧：分支 / 标签 / 提交；`null` 表示工作区。 */
  head: string | null;
  /** 目标分支（基线）；`null` 表示自动基线。 */
  base: string | null;
  /** 主标题；为空时界面按「仓库 · head 相对 base」自己拼。 */
  label: string;
  /** 来源：`user` 或第三方脚本写的 `job:<slug>` 之类。 */
  source: string;
  createdAt: number;
  updatedAt: number;
};

/** 磁盘文档的版本。形态变了直接改它、旧文档报「不再支持」，不留迁移分支。 */
export const GIT_COMPARE_PINS_VERSION = 1;

/** 收藏条要在一屏里扫完：多了就靠标签区分，而不是靠滚动。 */
export const MAX_GIT_COMPARE_PINS = 24;

const MAX_TEXT = 200;
const MAX_REF = 400;
const MAX_SOURCE = 80;
const MAX_REPOSITORY = 4000;

function text(value: unknown, max = MAX_TEXT): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function refName(value: unknown): string | null {
  return text(value, MAX_REF) || null;
}

/** 仓库路径去掉末尾分隔符：`/a/b/` 与 `/a/b` 是同一个仓库。 */
export function normalizePinRepository(value: unknown): string {
  const raw = text(value, MAX_REPOSITORY);
  if (!raw) return '';
  const trimmed = raw.replace(/[\\/]+$/, '');
  return trimmed || raw;
}

/** 一份比较的身份：仓库与两侧 ref 都相同才是同一份收藏。 */
export function gitComparePinId(repository: unknown, head: unknown, base: unknown): string {
  const repo = normalizePinRepository(repository);
  const left = refName(head) ?? '';
  const right = refName(base) ?? '';
  return `${repo}::${left}::${right}`;
}

export type GitCompareTarget = {
  repository?: unknown;
  head?: unknown;
  base?: unknown;
  id?: unknown;
};

/** 当前这份比较是不是已经收藏了（面板决定显示实心还是空心星）。 */
export function findGitComparePin(
  pins: GitComparePin[] | null | undefined,
  target: GitCompareTarget | null | undefined,
): GitComparePin | null {
  if (!Array.isArray(pins) || !pins.length || !target) return null;
  const id = text(target.id) || gitComparePinId(target.repository, target.head, target.base);
  return pins.find((pin) => pin.id === id) ?? null;
}

/** 一份外来数据（文件里的一行、第三方脚本的入参）→ 合法收藏；读不懂就丢弃。 */
export function normalizeGitComparePin(input: unknown, options: { now?: number } = {}): GitComparePin | null {
  if (!input || typeof input !== 'object') return null;
  const record = input as Record<string, unknown>;
  const repository = normalizePinRepository(record.repository);
  if (!repository) return null;
  const head = refName(record.head);
  const base = refName(record.base);
  const now = options.now ?? Date.now();
  const createdAt = Number.isFinite(record.createdAt) ? Number(record.createdAt) : now;
  const updatedAt = Number.isFinite(record.updatedAt) ? Number(record.updatedAt) : createdAt;
  return {
    id: gitComparePinId(repository, head, base),
    repository,
    head,
    base,
    label: text(record.label),
    source: text(record.source, MAX_SOURCE) || 'user',
    createdAt,
    updatedAt,
  };
}

/** 新的在前；超过上限的旧收藏自然掉出（不是凭空删除文件里的东西，是列表的窗口）。 */
export function orderGitComparePins(pins: GitComparePin[]): GitComparePin[] {
  return [...pins].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, MAX_GIT_COMPARE_PINS);
}

/** 整个文档（`{ version, pins }`）→ 收藏列表；坏行丢掉、重复按第一份算。 */
export function readGitComparePins(value: unknown): GitComparePin[] {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const list = Array.isArray(raw.pins) ? raw.pins : [];
  const pins: GitComparePin[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const pin = normalizeGitComparePin(entry);
    if (!pin || seen.has(pin.id)) continue;
    seen.add(pin.id);
    pins.push(pin);
  }
  return orderGitComparePins(pins);
}

/** 落盘形态：版本号 + 排好序的收藏。 */
export function gitComparePinsDocument(pins: GitComparePin[]): { version: number; pins: GitComparePin[] } {
  return { version: GIT_COMPARE_PINS_VERSION, pins: orderGitComparePins(pins) };
}

/**
 * 收藏 / 更新一份比较。
 *
 * 同一份比较再收藏一次只刷新时间：标签留空时保留上一次的标签（第三方脚本先给了
 * `job:<slug>` 的名字，用户在面板里再点一次不会把它抹掉）。
 */
export function upsertGitComparePin(
  pins: GitComparePin[],
  input: unknown,
  options: { now?: number } = {},
): { pins: GitComparePin[]; pin: GitComparePin | null } {
  const now = options.now ?? Date.now();
  const pin = normalizeGitComparePin(input, { now });
  if (!pin) return { pins: orderGitComparePins(pins), pin: null };
  const existing = pins.find((entry) => entry.id === pin.id);
  const next: GitComparePin = {
    ...pin,
    label: pin.label || existing?.label || '',
    createdAt: existing?.createdAt ?? pin.createdAt,
    updatedAt: now,
  };
  return {
    pins: orderGitComparePins([next, ...pins.filter((entry) => entry.id !== pin.id)]),
    pin: next,
  };
}

/** 取消收藏：给 id，或给 `repository + head + base`（脚本更好写）。 */
export function removeGitComparePin(pins: GitComparePin[], target: unknown): GitComparePin[] {
  const record = typeof target === 'string' ? { id: target } : ((target || {}) as GitCompareTarget);
  const id = text(record.id) || gitComparePinId(record.repository, record.head, record.base);
  return orderGitComparePins(pins.filter((entry) => entry.id !== id));
}

/** 仓库末段名字（面板宽度只有三百来像素，标题里放不下绝对路径）。 */
export function pinRepositoryName(pin: GitComparePin | null | undefined): string {
  const parts = normalizePinRepository(pin?.repository).split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

export function pinHeadLabel(pin: GitComparePin | null | undefined): string {
  return pin?.head || '工作区';
}

export function pinBaseLabel(pin: GitComparePin | null | undefined): string {
  return pin?.base || '自动基线';
}

/** 副标题：「仓库 · head 相对 base」，总是完整地说明这份比较是什么。 */
export function gitComparePinSubtitle(pin: GitComparePin | null | undefined): string {
  const name = pinRepositoryName(pin) || '仓库';
  return `${name} · ${pinHeadLabel(pin)} 相对 ${pinBaseLabel(pin)}`;
}

/** 主标题：第三方给的标签优先，否则就是副标题。 */
export function gitComparePinTitle(pin: GitComparePin | null | undefined): string {
  return text(pin?.label) || gitComparePinSubtitle(pin);
}
