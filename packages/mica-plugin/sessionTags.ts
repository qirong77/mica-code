/**
 * 内置会话标签（`$MICA_HOME/session-tags.json`）的共享模型。
 *
 * 文件结构与插件来源的会话行标记相同（`version` / `name` / `options` / `assignments`，
 * 见 `sessionAnnotations.ts`）。云端同步按规范字节比较与存储：assignments 的会话按 id
 * 排序、每个会话的标签按 options 定义顺序排列、丢掉已不存在的标签 id，所以同一份语义
 * 无论从哪台机器来都得到同一串字节。
 *
 * 桌面宿主（同步、右键菜单）与 CLI 启动参数（`--tag`）共用这一份编解码、合并和
 * 打标逻辑；两个进程写的是同一份文档，不能各自维护一套归一化规则。
 */
import { createHash } from 'node:crypto';
import {
  normalizeSessionAnnotations,
  SESSION_ANNOTATIONS_VERSION,
  type SessionAnnotationOption,
  type SessionAnnotations,
} from './sessionAnnotations.js';

/** 内置标签的来源 id：回写时用它定位文件（插件来源用插件自己的 id）。 */
export const BUILTIN_TAGS_PROVIDER_ID = 'session-tags';
export const BUILTIN_TAGS_FILE = 'session-tags.json';
export const BUILTIN_TAGS_NAME = '标签';

/** 第一次内置化时预置的标签：待办 / 稍后 / 参考。颜色沿用旧版色板，明暗主题上都看得清。 */
export const DEFAULT_BUILTIN_TAGS: SessionAnnotationOption[] = [
  { id: 'todo', label: '待办', color: '#FF9500' },
  { id: 'later', label: '稍后', color: '#007AFF' },
  { id: 'reference', label: '参考', color: '#28CD41' },
];

/** 与 renderer 的 ANNOTATION_COLOR_PALETTE 同序：CLI 新建标签时按它取色。 */
const ANNOTATION_COLOR_PALETTE = [
  '#FF3B30',
  '#FF9500',
  '#FFCC00',
  '#28CD41',
  '#007AFF',
  '#AF52DE',
  '#8E8E93',
  '#FF2D55',
  '#00C7BE',
  '#30B0C7',
  '#FF6482',
  '#A2845E',
];
const MAX_OPTIONS = 24;
const MAX_LABEL_CHARS = 24;

/** 归一到内置标签的落盘结构（名字缺省为「标签」，其余与通用标记同口径）。 */
export function normalizeBuiltinTags(raw: unknown): SessionAnnotations {
  return normalizeSessionAnnotations(raw, BUILTIN_TAGS_NAME);
}

function canonical(data: SessionAnnotations) {
  const order = new Map(data.options.map((option, index) => [option.id, index]));
  const assignments: Record<string, string[]> = {};
  for (const sessionId of Object.keys(data.assignments).sort()) {
    const ids = [...new Set(data.assignments[sessionId] ?? [])]
      .filter((id) => order.has(id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    if (ids.length > 0) assignments[sessionId] = ids;
  }
  return {
    version: SESSION_ANNOTATIONS_VERSION,
    name: data.name,
    options: data.options.map(({ id, label, color }) => ({ id, label, color })),
    assignments,
  };
}

/** 一份标签文档的规范字节（规范 JSON，UTF-8）。 */
export function encodeSessionTags(raw: unknown): Buffer {
  return Buffer.from(JSON.stringify(canonical(normalizeBuiltinTags(raw))));
}

/** 解出云端/规范字节里的标签文档；格式不认识或损坏直接报错，交给调用方忽略这一次。 */
export function decodeSessionTags(bytes: Uint8Array): SessionAnnotations {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new Error('云端会话标签数据格式无效或不再支持');
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (raw as { version?: unknown }).version !== SESSION_ANNOTATIONS_VERSION ||
    !Array.isArray((raw as { options?: unknown }).options) ||
    !(raw as { assignments?: unknown }).assignments ||
    typeof (raw as { assignments?: unknown }).assignments !== 'object' ||
    Array.isArray((raw as { assignments?: unknown }).assignments)
  ) {
    throw new Error('云端会话标签数据格式无效或不再支持');
  }
  return canonical(normalizeBuiltinTags(raw));
}

/** 预置默认标签的规范字节：用来判断一份本地文档是不是「刚预置、还没被用户改过」。 */
export const DEFAULT_TAGS_BYTES = encodeSessionTags({
  name: BUILTIN_TAGS_NAME,
  options: DEFAULT_BUILTIN_TAGS,
  assignments: {},
});

/** 标签名与 renderer 的 cleanAnnotationLabel 同一口径：去控制字符、收拢空白、最多 24 字。 */
export function cleanSessionTagLabel(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_CHARS);
}

export type ApplySessionTagsResult =
  | {
      ok: true;
      data: SessionAnnotations;
      /** 按请求顺序（去重）解析出的标签项；新建的也包含在内。 */
      resolved: SessionAnnotationOption[];
      /** 本次新建的标签项（为空表示全是已有标签）。 */
      created: SessionAnnotationOption[];
    }
  | { ok: false; error: string };

/**
 * 给一个会话挂上若干标签。参数可以是标签的 id 或显示名（大小写不敏感）；找不到时
 * 新建一个标签项（沿用右键菜单的 `opt-N` id 与色板顺序），这样 CLI / 自动化不需要
 * 先手动建好标签才能打标。
 */
export function applySessionTags(
  input: SessionAnnotations,
  sessionId: string,
  requested: readonly string[],
): ApplySessionTagsResult {
  const id = sessionId.trim();
  if (!id) return { ok: false, error: '缺少会话 id，无法打标签' };
  const data = normalizeBuiltinTags(input);
  const options = [...data.options];
  const resolved: SessionAnnotationOption[] = [];
  const created: SessionAnnotationOption[] = [];
  const seen = new Set<string>();

  for (const raw of requested) {
    const token = String(raw ?? '').trim();
    if (!token) return { ok: false, error: '标签名不能为空' };
    const lower = token.toLowerCase();
    let option =
      options.find((candidate) => candidate.id === token) ??
      options.find((candidate) => candidate.label.toLowerCase() === lower);
    if (!option) {
      const label = cleanSessionTagLabel(token);
      if (!label) return { ok: false, error: '标签名不能为空' };
      if (options.length >= MAX_OPTIONS) {
        return { ok: false, error: `最多 ${MAX_OPTIONS} 个标签，先删掉几个不再用的` };
      }
      if (options.some((candidate) => candidate.label.toLowerCase() === label.toLowerCase())) {
        return { ok: false, error: `已经有「${label}」了` };
      }
      const taken = new Set(options.map((candidate) => candidate.id));
      let index = 1;
      while (taken.has(`opt-${index}`)) index += 1;
      const usedColors = new Set(options.map((candidate) => candidate.color.toUpperCase()));
      const color =
        ANNOTATION_COLOR_PALETTE.find((value) => !usedColors.has(value.toUpperCase())) ??
        ANNOTATION_COLOR_PALETTE[options.length % ANNOTATION_COLOR_PALETTE.length]!;
      option = { id: `opt-${index}`, label, color };
      options.push(option);
      created.push(option);
    }
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    resolved.push(option);
  }

  const order = new Map(options.map((option, index) => [option.id, index]));
  const current = data.assignments[id] ?? [];
  const nextIds = [...new Set([...current, ...resolved.map((option) => option.id)])].sort(
    (a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0),
  );
  return {
    ok: true,
    data: { ...data, options, assignments: { ...data.assignments, [id]: nextIds } },
    resolved,
    created,
  };
}

/** 云端文档规范字节的哈希（与桌面 cloud-document-sync 的 `hashOf` 同口径）。 */
export function sessionTagsHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const EMPTY_TAGS = { version: SESSION_ANNOTATIONS_VERSION, name: BUILTIN_TAGS_NAME, options: [], assignments: {} };

const sameOption = (a: SessionAnnotationOption, b: SessionAnnotationOption) =>
  a.label === b.label && a.color === b.color;

/** 字段级三方合并：一边没改跟另一边；两边改成不同值算冲突，取本机。 */
function pickField<T>(base: T, local: T, remote: T, markConflict: () => void): T {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;
  markConflict();
  return local;
}

function mergeOptions(
  base: SessionAnnotations,
  local: SessionAnnotations,
  remote: SessionAnnotations,
  markConflict: () => void,
): SessionAnnotationOption[] {
  const b = new Map(base.options.map((option) => [option.id, option]));
  const l = new Map(local.options.map((option) => [option.id, option]));
  const r = new Map(remote.options.map((option) => [option.id, option]));
  const options: SessionAnnotationOption[] = [];
  for (const [id, lo] of l) {
    const bo = b.get(id);
    const ro = r.get(id);
    if (ro) {
      if (!bo) {
        // 两边都新增了同一 id：字段一致就一份，不一致算冲突、取本机
        if (!sameOption(lo, ro)) markConflict();
        options.push(lo);
      } else {
        options.push({
          id,
          label: pickField(bo.label, lo.label, ro.label, markConflict),
          color: pickField(bo.color, lo.color, ro.color, markConflict),
        });
      }
    } else if (!bo) {
      // 本机新增、远端没有
      options.push(lo);
    } else if (!sameOption(lo, bo)) {
      // 本机改过、远端删了：保留本机的修改（用户在这边刚改过它）
      markConflict();
      options.push(lo);
    }
    // 否则：远端删了、本机没动 → 跟随删除
  }
  for (const [id, ro] of r) {
    if (l.has(id)) continue;
    const bo = b.get(id);
    if (!bo) {
      // 远端新增
      options.push(ro);
    } else if (!sameOption(ro, bo)) {
      // 本机删了、远端改了：以本机的删除为准，但记一笔冲突
      markConflict();
    }
  }
  return options;
}

function mergeAssignments(
  base: SessionAnnotations,
  local: SessionAnnotations,
  remote: SessionAnnotations,
  options: SessionAnnotationOption[],
  markConflict: () => void,
): Record<string, string[]> {
  const orderIndex = new Map(options.map((option, index) => [option.id, index]));
  const localOptionIds = new Set(local.options.map((option) => option.id));
  const remoteOptionIds = new Set(remote.options.map((option) => option.id));
  const sessionIds = new Set([
    ...Object.keys(base.assignments),
    ...Object.keys(local.assignments),
    ...Object.keys(remote.assignments),
  ]);
  const assignments: Record<string, string[]> = {};
  for (const sessionId of [...sessionIds].sort()) {
    const bl = base.assignments[sessionId] ?? [];
    const ll = local.assignments[sessionId] ?? [];
    const rl = remote.assignments[sessionId] ?? [];
    const kept: string[] = [];
    for (const id of new Set([...bl, ...ll, ...rl])) {
      if (!orderIndex.has(id)) continue;
      const inBase = bl.includes(id);
      const inLocal = ll.includes(id);
      const inRemote = rl.includes(id);
      let present: boolean;
      if (!localOptionIds.has(id) || !remoteOptionIds.has(id)) {
        // 这个标签只存在于合并后的一侧（单边新增 / 单边改了另一边删了）：跟那一侧
        present = localOptionIds.has(id) ? inLocal : inRemote;
      } else if (inLocal === inRemote) {
        present = inLocal;
      } else if (inLocal === inBase) {
        present = inRemote;
      } else if (inRemote === inBase) {
        present = inLocal;
      } else {
        markConflict();
        present = inLocal;
      }
      if (present) kept.push(id);
    }
    kept.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
    if (kept.length > 0) assignments[sessionId] = kept;
  }
  return assignments;
}

function mergeThreeWay(base: SessionAnnotations, local: SessionAnnotations, remote: SessionAnnotations) {
  let conflict = false;
  const markConflict = () => {
    conflict = true;
  };
  const options = mergeOptions(base, local, remote, markConflict);
  const assignments = mergeAssignments(base, local, remote, options, markConflict);
  const name = pickField(base.name, local.name, remote.name, markConflict);
  return { doc: { version: SESSION_ANNOTATIONS_VERSION, name, options, assignments }, conflict };
}

/**
 * 三方合并两份规范字节的标签文档，返回 `{ bytes, conflict }`。
 *
 * `base` 为 null（还没有共同祖先）时：刚预置的默认标签让位于远端，远端还是默认标签则
 * 保留本机，否则按「空祖先」取并集。
 */
export function mergeSessionTags(
  base: Uint8Array | null,
  local: Uint8Array | null,
  remote: Uint8Array | null,
): { bytes: Buffer | null; conflict: boolean } {
  const baseBytes = base ? Buffer.from(base) : null;
  const localBytes = local ? Buffer.from(local) : null;
  const remoteBytes = remote ? Buffer.from(remote) : null;
  if (!remoteBytes) {
    return localBytes && !(baseBytes && baseBytes.equals(localBytes))
      ? { bytes: localBytes, conflict: true }
      : { bytes: null, conflict: false };
  }
  if (!localBytes) return { bytes: remoteBytes, conflict: false };
  if (baseBytes && baseBytes.equals(localBytes)) return { bytes: remoteBytes, conflict: false };
  if (baseBytes && baseBytes.equals(remoteBytes)) return { bytes: localBytes, conflict: false };
  const l = decodeSessionTags(localBytes);
  const r = decodeSessionTags(remoteBytes);
  let merged: { doc: SessionAnnotations; conflict: boolean };
  if (!baseBytes) {
    if (encodeSessionTags(l).equals(DEFAULT_TAGS_BYTES)) return { bytes: remoteBytes, conflict: false };
    if (encodeSessionTags(r).equals(DEFAULT_TAGS_BYTES)) return { bytes: localBytes, conflict: false };
    merged = mergeThreeWay(EMPTY_TAGS, l, r);
  } else {
    merged = mergeThreeWay(decodeSessionTags(baseBytes), l, r);
  }
  return { bytes: encodeSessionTags(merged.doc), conflict: merged.conflict };
}
