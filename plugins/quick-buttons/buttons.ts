/**
 * 快捷按钮的数据：会话里的一排「打开某个页面」的入口。
 *
 * 存在会话快照的 `pluginState['quick-buttons']` 里（`ctx.sessionState`），所以它跟着这条
 * 对话走：切到别的会话看不到这一排，resume / fork 带得回来，压缩改不到它。
 *
 * 为什么只有「打开一个链接」：按钮唯一不可替代的价值是省掉「复制地址、切窗口、粘上去」。
 * 放进输入框、开新会话、打开文件这些落点各自都有更直接的做法，做成按钮只让这一排更难读、
 * 让模型多一类要判断的东西。要更多能力，就用工具，不要用按钮。
 *
 * 同一份状态里还存着项目配置选择器的选中值（`selections`）：那是用户在输入框上方点出来的
 * 当前项（例如「当前需求」），选项集来自项目目录的 `.mica/quick-buttons.json`（见 `project.ts`）。
 */
import { isRecord } from '@packages/mica-common/guards.js';

export const QUICK_BUTTONS_STATE_VERSION = 2;

/**
 * 一排按钮的上限。
 *
 * 输入框上方的位置是有限的：按钮再多，用户就得先读一排字才能找到要点的那一个，比自己去
 * 做还慢。超出的部分由插件拒绝，让模型自己挑最常用的那几个。
 */
export const QUICK_BUTTON_LIMIT = 6;

export const QUICK_BUTTON_LABEL_MAX = 12;
export const QUICK_BUTTON_DESCRIPTION_MAX = 120;
export const QUICK_BUTTON_URL_MAX = 2_000;

export type QuickButton = {
  /** 会话内唯一，同时是页面上的 React key 与点击时回传的 key。 */
  id: string;
  label: string;
  /** 要打开的地址（只认 http / https）。 */
  url: string;
  /** 悬停时那句话：这个页面是干什么的、点开能看到什么。 */
  description?: string;
};

export type QuickButtonInput = {
  id?: unknown;
  label?: unknown;
  url?: unknown;
  description?: unknown;
};

export type QuickButtonsState = {
  version: number;
  buttons: QuickButton[];
  /**
   * 用户在项目配置的选择器里选中的值：`{ [选择器 id]: 选项 value }`。
   *
   * 存在会话状态里（跟着这条会话走，不写回项目目录）；选项集本身每次从项目的
   * `.mica/quick-buttons.json` 现读，所以配置里删掉的选项不会留在界面上。
   */
  selections: Record<string, string>;
};

/** 选择器的选中值上限：与项目配置里选项 value 的上限一致。 */
export const QUICK_SELECTION_VALUE_MAX = 120;
const QUICK_SELECTION_LIMIT = 8;

/** id 只认小写 slug：它同时要过宿主快捷按钮的 id 约定（`isValidPluginPanelShortcutId`）。 */
export function isValidQuickButtonId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && /^[a-z0-9][a-z0-9._-]*$/.test(value);
}

/**
 * 读回状态，认不出的部分整条丢掉。
 *
 * 状态文件是插件自己的，但仍然清洗一遍：模型写下的字段经手过一个模型，历史版本可能留下
 * 少一个字段的条目——一条点不动的按钮比没有更糟。
 */
export function normalizeQuickButtonsState(input: unknown): QuickButtonsState {
  const raw = isRecord(input) ? input : {};
  const buttons: QuickButton[] = [];
  const ids = new Set<string>();
  for (const entry of Array.isArray(raw.buttons) ? raw.buttons : []) {
    const button = normalizeQuickButton(entry);
    if (!button || ids.has(button.id)) continue;
    ids.add(button.id);
    buttons.push(button);
    if (buttons.length >= QUICK_BUTTON_LIMIT) break;
  }
  return { version: QUICK_BUTTONS_STATE_VERSION, buttons, selections: normalizeSelections(raw.selections) };
}

export function readQuickButtons(input: unknown): QuickButton[] {
  return normalizeQuickButtonsState(input).buttons;
}

export function readQuickButtonsState(input: unknown): QuickButtonsState {
  return normalizeQuickButtonsState(input);
}

/** 选择器的选中值：键必须像选择器 id（slug），值只留非空字符串，条目数有上限。 */
export function normalizeSelections(input: unknown): Record<string, string> {
  const raw = isRecord(input) ? input : {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!isValidQuickButtonId(key)) continue;
    const selected = trimTo(value, QUICK_SELECTION_VALUE_MAX);
    if (!selected) continue;
    Object.defineProperty(out, key, { value: selected, enumerable: true, configurable: true, writable: true });
    if (++count >= QUICK_SELECTION_LIMIT) break;
  }
  return out;
}

/** 单条校验：没有可打开的地址就是一条点不动的按钮，直接丢掉。 */
export function normalizeQuickButton(input: unknown): QuickButton | null {
  const raw = isRecord(input) ? input : {};
  const id = trimTo(raw.id, 40);
  const label = trimTo(raw.label, QUICK_BUTTON_LABEL_MAX);
  const url = trimTo(raw.url, QUICK_BUTTON_URL_MAX);
  if (!isValidQuickButtonId(id) || !label || !isOpenableUrl(url)) return null;
  const description = trimTo(raw.description, QUICK_BUTTON_DESCRIPTION_MAX);
  return { id, label, url, ...(description ? { description } : {}) };
}

/**
 * 整排校验：一条不合格就整批拒绝（不会只落一半）。
 *
 * 失败直接抛错：这条路径后面跟着一次工具调用，模型会看到原因并改参数，比静默丢弃
 * 「我建了但页面上没有」好得多。
 */
export function replaceQuickButtons(inputs: readonly QuickButtonInput[]): QuickButton[] {
  const buttons: QuickButton[] = [];
  const taken = new Set<string>();
  for (const input of inputs) {
    const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
    const id = requestedId || newButtonId(input.label, taken);
    if (!isValidQuickButtonId(id)) {
      throw new Error(`id「${id}」不合法：只能是小写字母、数字、点、下划线或短横线，且以字母或数字开头`);
    }
    const button = normalizeQuickButton({ ...input, id });
    if (!button) throw new Error(describeInvalid(input));
    if (taken.has(id)) throw new Error(`id「${id}」重复：一排按钮里 id 必须唯一`);
    taken.add(id);
    buttons.push(button);
    if (buttons.length > QUICK_BUTTON_LIMIT) {
      throw new Error(`按钮最多 ${QUICK_BUTTON_LIMIT} 个：挑最常用的几个，其余写在回复里`);
    }
  }
  return buttons;
}

/** 从中文标签也能得到一个可用的 id：取不到 ASCII 就按序号排。 */
export function newButtonId(label: unknown, taken: Set<string>): string {
  const slug = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  if (slug && /^[a-z0-9]/.test(slug) && !taken.has(slug)) return slug;
  for (let index = 1; index <= 99; index += 1) {
    const id = slug ? `${slug}-${index}` : `button-${index}`;
    if (!taken.has(id)) return id;
  }
  return `button-${Date.now().toString(36)}`;
}

export function isOpenableUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 给模型看的按钮清单（工具结果）。
 *
 * `desktop` 为 false 时把「点一下」换成「直接用这一行」：TUI / `mica exec` 里没有输入框
 * 上方那一排，同一份内容只能以链接的形式交出去——那正是 CLI 里这个能力的全部。
 */
export function formatQuickButtons(buttons: readonly QuickButton[], { desktop }: { desktop: boolean }): string {
  const list = Array.isArray(buttons) ? buttons : [];
  if (list.length === 0) {
    return desktop ? '当前会话没有快捷按钮了。输入框上方那一排已经收起来。' : '当前会话没有快捷按钮。';
  }
  const head = desktop
    ? `当前会话有 ${list.length} 个快捷按钮，显示在输入框上方：`
    : `当前会话有 ${list.length} 个快捷按钮。这个宿主里没有输入框上方的按钮，直接用下面的链接：`;
  return [head, ...list.map((button) => `- ${buttonLine(button)}`)].join('\n');
}

/** 一行按钮摘要：`标签 → 地址`（有描述时带上一句），工具结果用它。 */
export function buttonLine(button: QuickButton): string {
  const description = button.description ? `（${oneLine(button.description)}）` : '';
  return `${button.label} → ${button.url}${description}`;
}

function describeInvalid(input: QuickButtonInput): string {
  if (!trimTo(input.label, QUICK_BUTTON_LABEL_MAX)) return '缺少 label（按钮上的字，最多 12 个字）';
  if (!isOpenableUrl(input.url)) return '需要 url，且只能是 http / https 地址';
  return '这条按钮不合格';
}

function trimTo(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** 摘要压成一行：工具结果里不该出现换行。 */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}
