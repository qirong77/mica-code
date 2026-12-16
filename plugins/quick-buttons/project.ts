/**
 * 项目级配置：`<会话 cwd>/.mica/quick-buttons.json`。
 *
 * 模型给的 `quick_buttons` 是**这一次会话**的一排链接；项目配置是**这个目录**里一直在的
 * 东西——「打开看板」这种入口，以及「当前需求是哪一个」这种要在一组固定项里切换的选择器
 * （`selectors`）。它跟着项目走，不随会话清空：换一条会话打开同一个目录，选择器还在。
 *
 * 为什么是文件而不是让模型每轮现说：选项来自项目里的文件（例如 `spaces/<slug>/space.md`），
 * 模型每轮都要重新读一遍、点一下还要投递一轮消息；文件在这里，插件按 cwd 现读现给，点选项
 * 只改本会话的选中值。
 *
 * 配置读不到 / 写错了都当「没有配置」：一个拼错的文件不该让这一排按钮消失，更不该让页面
 * 打不开。选项集里认不出的条目逐条丢掉，不整份拒绝——与 `buttons.ts` 的清洗同一条规则。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import {
  QUICK_BUTTON_LIMIT,
  isValidQuickButtonId,
  newButtonId,
  normalizeQuickButton,
  type QuickButton,
} from './buttons.js';

export const PROJECT_CONFIG_PATH = '.mica/quick-buttons.json';
export const PROJECT_CONFIG_MAX_BYTES = 64 * 1024;

/** 选择器条数 / 每个选择器的选项上限（宿主菜单最多 20 行，多的在宿主那边也会被裁掉）。 */
export const SELECTOR_LIMIT = 3;
export const SELECTOR_OPTION_LIMIT = 20;
export const SELECTOR_VALUE_MAX = 120;
export const SELECTOR_OPTION_LABEL_MAX = 40;
export const SELECTOR_OPTION_DETAIL_MAX = 40;
/** 快捷按钮上的字：宿主那一排只给 24 个字。 */
export const SELECTOR_PILL_MAX = 24;

export type QuickSelectorOption = {
  value: string;
  label: string;
  /** 菜单里右边那一列（状态、分支这类）：纯展示，不参与匹配。 */
  detail?: string;
};

export type QuickSelector = {
  id: string;
  /** 胶囊上的前缀（「需求」），与选项标签拼成「需求：xxx」。 */
  label: string;
  icon?: string;
  /** 没有可选项时的说明（由插件说，宿主不猜）。 */
  description?: string;
  options: QuickSelectorOption[];
};

export type ProjectQuickButtons = {
  buttons: QuickButton[];
  selectors: QuickSelector[];
};

export const EMPTY_PROJECT_QUICK_BUTTONS: ProjectQuickButtons = { buttons: [], selectors: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimTo(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/**
 * 读这个目录的项目配置。
 *
 * `cwd` 为空（还没有工作目录、或宿主不给）时直接当没有配置；文件缺失、不是 JSON、太大、
 * 或字段写错都只丢各自的部分，不抛错。
 */
export function readProjectQuickButtons(cwd: string | undefined): ProjectQuickButtons {
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  if (!dir) return EMPTY_PROJECT_QUICK_BUTTONS;
  let text = '';
  try {
    const path = join(dir, PROJECT_CONFIG_PATH);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > PROJECT_CONFIG_MAX_BYTES) return EMPTY_PROJECT_QUICK_BUTTONS;
    text = readFileSync(path, 'utf8');
  } catch {
    return EMPTY_PROJECT_QUICK_BUTTONS;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return EMPTY_PROJECT_QUICK_BUTTONS;
  }
  if (!isRecord(raw)) return EMPTY_PROJECT_QUICK_BUTTONS;
  const buttons = readProjectButtons(raw.buttons);
  const selectors = readSelectors(raw.selectors, dir);
  return { buttons, selectors };
}

/** 配置里的静态链接按钮：和模型那排共用同一份校验，不合格的逐条丢掉。 */
function readProjectButtons(value: unknown): QuickButton[] {
  if (!Array.isArray(value)) return [];
  const buttons: QuickButton[] = [];
  const taken = new Set<string>();
  for (const entry of value.slice(0, 32)) {
    if (!isRecord(entry)) continue;
    const requestedId = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (requestedId && !isValidQuickButtonId(requestedId)) continue;
    const id = requestedId || newButtonId(entry.label, taken);
    if (taken.has(id)) continue;
    const button = normalizeQuickButton({ ...entry, id });
    if (!button) continue;
    taken.add(id);
    buttons.push(button);
    if (buttons.length >= QUICK_BUTTON_LIMIT) break;
  }
  return buttons;
}

function readSelectors(value: unknown, cwd: string): QuickSelector[] {
  if (!Array.isArray(value)) return [];
  const selectors: QuickSelector[] = [];
  const ids = new Set<string>();
  for (const entry of value.slice(0, SELECTOR_LIMIT * 2)) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || !isValidQuickButtonId(id) || ids.has(id)) continue;
    const label = trimTo(entry.label, SELECTOR_PILL_MAX) || id;
    const icon = trimTo(entry.icon, 40);
    const description = trimTo(entry.description, 120);
    let options: QuickSelectorOption[] = [];
    if (Array.isArray(entry.options)) options = normalizeOptions(entry.options);
    else if (isRecord(entry.source)) options = resolveSourceOptions(cwd, entry.source);
    else continue;
    ids.add(id);
    selectors.push({
      id,
      label,
      ...(icon ? { icon } : {}),
      ...(description ? { description } : {}),
      options,
    });
    if (selectors.length >= SELECTOR_LIMIT) break;
  }
  return selectors;
}

function normalizeOptions(value: readonly unknown[]): QuickSelectorOption[] {
  const options: QuickSelectorOption[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, 120)) {
    if (!isRecord(entry)) continue;
    const optionValue = trimTo(entry.value, SELECTOR_VALUE_MAX);
    if (!optionValue || /[\u0000-\u001f]/.test(optionValue) || seen.has(optionValue)) continue;
    const label = trimTo(entry.label, SELECTOR_OPTION_LABEL_MAX) || optionValue;
    const detail = trimTo(entry.detail, SELECTOR_OPTION_DETAIL_MAX);
    seen.add(optionValue);
    options.push({ value: optionValue, label, ...(detail ? { detail } : {}) });
    if (options.length >= SELECTOR_OPTION_LIMIT) break;
  }
  return options;
}

/**
 * `source`：把「一堆子目录里每份文档的 frontmatter」摊成选项。
 *
 * work-space 的 `spaces/<slug>/space.md` 就是这种形状：一份需求一个目录、标题和状态写在
 * frontmatter 里。这里只认「子目录 + 一份 frontmatter 文件」这一种，不执行命令、不跑脚本
 * ——配置是项目里的文件，不该因为点了下菜单就跑起进程来。
 *
 * `dir` 必须落在 cwd 里面；`entry` 只能是文件名，不能带路径。
 */
function resolveSourceOptions(cwd: string, source: Record<string, unknown>): QuickSelectorOption[] {
  const dirRaw = trimTo(source.dir, 200);
  if (!dirRaw || isAbsolute(dirRaw)) return [];
  const entryRaw = trimTo(source.entry, 80) || 'space.md';
  if (/[\\/]/.test(entryRaw) || entryRaw.startsWith('.') || entryRaw.includes('..')) return [];
  let base = '';
  try {
    const root = resolve(cwd);
    base = resolve(root, dirRaw);
    if (base !== root && !base.startsWith(`${root}${sep}`)) return [];
  } catch {
    return [];
  }
  const valueField = trimTo(source.value, 40);
  const labelField = trimTo(source.label, 40);
  const detailField = trimTo(source.detail, 40);
  const exclude = new Set(
    (Array.isArray(source.exclude) ? source.exclude : [])
      .map((item) => trimTo(item, 80))
      .filter(Boolean),
  );

  let entries: Array<{ name: string; dir: boolean }> = [];
  try {
    entries = readdirSync(base, { withFileTypes: true })
      .slice(0, 200)
      .map((entry) => ({ name: entry.name, dir: entry.isDirectory() }));
  } catch {
    return [];
  }

  const rows: Array<{ option: QuickSelectorOption; mtime: number }> = [];
  for (const entry of entries) {
    if (!entry.dir) continue;
    if (entry.name.startsWith('.') || entry.name.startsWith('_') || exclude.has(entry.name)) continue;
    const file = join(base, entry.name, entryRaw);
    let text = '';
    let mtime = 0;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      mtime = stat.mtimeMs || 0;
      text = readFileSync(file, 'utf8').slice(0, 8192);
    } catch {
      continue;
    }
    const data = parseFrontmatter(text);
    const value = trimTo(data[valueField], SELECTOR_VALUE_MAX) || entry.name;
    if (!value || /[\u0000-\u001f]/.test(value)) continue;
    const label = trimTo(data[labelField], SELECTOR_OPTION_LABEL_MAX) || entry.name;
    const detail = trimTo(data[detailField], SELECTOR_OPTION_DETAIL_MAX);
    rows.push({
      option: { value, label, ...(detail ? { detail } : {}) },
      mtime,
    });
  }
  // 最近改过的排前面：正在做的需求通常刚动过。
  rows.sort((a, b) => b.mtime - a.mtime || a.option.value.localeCompare(b.option.value));
  const options: QuickSelectorOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.option.value)) continue;
    seen.add(row.option.value);
    options.push(row.option);
    if (options.length >= SELECTOR_OPTION_LIMIT) break;
  }
  return options;
}

/** 最小 frontmatter 解析：只要顶层 `key: value` 标量 / 行内数组，够取标题、状态、slug。 */
export function parseFrontmatter(text: string): Record<string, string> {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const data: Record<string, string> = {};
  if (!match) return data;
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([a-zA-Z][\w-]*):\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    const [, key, raw] = pair;
    const inline = /^\[.*\]$/.test(raw!);
    const value = inline
      ? raw!
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim().replace(/^(['"])(.*)\1$/, '$2'))
          .filter(Boolean)
          .join('、')
      : raw!.replace(/^(['"])(.*)\1$/, '$2');
    data[key!] = value;
  }
  return data;
}

/** 选择器胶囊的 id / 菜单名：与配置里的 id 区分开，免得跟模型按钮的 id 撞上。 */
export function selectorShortcutId(selectorId: string): string {
  return `pick-${selectorId}`;
}

export function selectorMenuName(selectorId: string): string {
  return `pick-${selectorId}`;
}

/** 菜单行回传的 `key`：`<选择器 id>:<选项 value>`。选择器 id 不含冒号，按第一个冒号切。 */
export function selectionActionKey(selectorId: string, value: string): string {
  return `${selectorId}:${value}`;
}

export function parseSelectionKey(key: string): { selectorId: string; value: string } | null {
  const index = key.indexOf(':');
  if (index <= 0) return null;
  const selectorId = key.slice(0, index);
  const value = key.slice(index + 1);
  if (!selectorId || !value) return null;
  return { selectorId, value };
}

/** 胶囊上的字：`需求：xxx`；总长压到宿主那一排的 24 个字以内。 */
export function composeSelectorLabel(selector: QuickSelector, optionLabel: string): string {
  const text = `${selector.label}：${optionLabel || '未选'}`;
  return text.length > SELECTOR_PILL_MAX ? `${text.slice(0, SELECTOR_PILL_MAX - 1)}…` : text;
}

/** 当前选中项（只认还在选项集里的 value：配置换了之后旧选中值当没选）。 */
export function selectedOption(
  selector: QuickSelector,
  selections: Record<string, string>,
): QuickSelectorOption | null {
  const value = selections?.[selector.id];
  if (!value) return null;
  return selector.options.find((option) => option.value === value) ?? null;
}

export type QuickSelection = {
  selector: QuickSelector;
  option: QuickSelectorOption;
};

/** 所有「选过且选项还在」的选择器——提示词里那一块和面板都读这一份。 */
export function resolvedSelections(
  project: ProjectQuickButtons,
  selections: Record<string, string>,
): QuickSelection[] {
  const out: QuickSelection[] = [];
  for (const selector of project.selectors) {
    const option = selectedOption(selector, selections);
    if (option) out.push({ selector, option });
  }
  return out;
}
