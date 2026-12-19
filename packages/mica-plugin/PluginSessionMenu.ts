import type { Disposable } from '@packages/mica-common/index.js';
import type { OperationOutcome } from '@packages/mica-diagnostics/operation.js';

/**
 * 插件在**会话右键菜单**里的动作。
 *
 * 一个能力拆成两半，因为两半分别存在于不同的进程、在不同的时刻被读：
 *
 * - **有哪些项**写在清单 `desktop.sessionMenu` 里。右键是同步交互：菜单要立刻画出来，
 *   不能为了「这个插件有没有菜单项」去冷启动一个 app-server。清单是静态数据，页面经
 *   配置页那份插件数据就能拿到。
 * - **点了做什么**由插件在自己的常驻宿主里注册（`ctx.sessionMenu.register()`）。处理器
 *   只活在插件所在的那个进程里，所以页面永远只是转发 `pluginId + action`。
 *
 * 与 `session-annotations`（会话行标记）的区别：那是**数据**——宿主按插件给的色槽画点、
 * 画勾选项；这里是**动作**——插件要真的跑一段自己的代码，并把结果（通常是剪贴板内容）
 * 交回页面。
 *
 * 注册口与「在哪画菜单」是两件事：桌面端画在自己的会话右键里，远程会话宿主
 * （`mica app-server --session-menu-host`）则把同一批动作转发给控制端的菜单。两者都只
 * 提供 `ctx.sessionMenu` 这一面，不因此把整个 `desktop` 能力面（面板、桌面入口）打开。
 */

/** 清单里的一个菜单项（`desktop.sessionMenu`）。 */
export type PluginSessionMenuItem = {
  /** 菜单上那一行文案。 */
  label: string;
  /**
   * 动作 id，交给插件自己的处理器分派。清单是 JSON，只能放数据，所以插件按 id switch。
   * 同一个插件里必须唯一——重复的 id 会让两个菜单项做同一件事。
   */
  action: string;
  /**
   * 这一行的线性图标名（kebab-case，取值见 `mica-config-ui/web/pluginIcons.tsx` 的 lucide 表）。
   *
   * 一个插件常常有好几项（快速压缩 / 模型压缩），共用一个插件图标时看不出区别，
   * 所以按行声明；省略时页面回落到插件自己的 `icon`。
   */
  icon?: string;
  /**
   * 放在菜单的哪一头。`top` 是菜单最上面（与这个会话本身最相关的动作），
   * 省略或 `bottom` 是宿主自己的项之后、删除之前——默认位置。
   */
  position?: 'top' | 'bottom';
  /**
   * 只在哪里出现。宿主有两处会话右键：侧栏那一行（`sidebar`）与主会话区（`chat`）。
   *
   * 省略＝两处都出——复制 Markdown、重命名这类对「这条会话」做的事在哪一处都成立。
   * 只对这条会话本身的**内容**动刀、只有正看着对话时才讲得通的项（例如压缩历史）
   * 写 `chat`，侧栏那行就不必被它占位。
   */
  surface?: 'sidebar' | 'chat';
};

/** 动作入参。 */
export type PluginSessionMenuInput = {
  action: string;
  /** 这条会话的 id；插件也可以直接读 `ctx.session.describe()`。 */
  sessionId?: string;
};

/**
 * 动作结果。
 *
 * - `copyText`：写进系统剪贴板。插件跑在 `mica app-server` 子进程里，那里面没有剪贴板，
 *   也不该自己去调 `pbcopy` / `xclip`（那只在一个平台上对）；页面收到后统一写。
 * - `message`：给用户看的一句话（已复制几条、没有可复制的内容…）。页面把它放进会话的
 *   notice 里——菜单动作没有别的可见位置。
 */
export type PluginSessionMenuResult = Partial<OperationOutcome> & {
  copyText?: string;
  message?: string;
};

export type PluginSessionMenuHandler = {
  run(input: PluginSessionMenuInput): PluginSessionMenuResult | void | Promise<PluginSessionMenuResult | void>;
};

export type PluginSessionMenuRegistration = Disposable & {
  pluginId: string;
};

/**
 * 宿主交给插件的会话菜单注册口（`ctx.sessionMenu`）。
 *
 * 一个插件只注册**一个**处理器，按 `action` 自己分派——菜单项的粒度在清单里，动作的
 * 分派在插件里，宿主两者都不解析。清单没有声明 `desktop.sessionMenu` 时这个面不存在
 * （`requires: ["sessionMenu"]` 的插件会在这种宿主里整插件跳过）。
 */
export type PluginSessionMenuApi = {
  register(handler: PluginSessionMenuHandler): PluginSessionMenuRegistration;
};

/** 进程内的处理器登记表：一个插件一个处理器，按动作 id 自己分派。 */
export class PluginSessionMenuRegistry {
  private readonly handlers = new Map<string, PluginSessionMenuHandler>();

  add(pluginId: string, handler: PluginSessionMenuHandler): PluginSessionMenuRegistration {
    this.handlers.set(pluginId, handler);
    return {
      pluginId,
      dispose: () => {
        if (this.handlers.get(pluginId) === handler) this.handlers.delete(pluginId);
      },
    };
  }

  get(pluginId: string): PluginSessionMenuHandler | null {
    return this.handlers.get(pluginId) ?? null;
  }

  ids(): string[] {
    return [...this.handlers.keys()];
  }
}

/* -------------------------------------------------------------- 归一化 */

const MAX_MESSAGE = 200;

/** 与 `mica-diagnostics/operation.ts` 的词表同源：只认这一套，别让别名漏进协议。 */
const SESSION_MENU_OUTCOMES = new Set<OperationOutcome['outcome']>([
  'success',
  'error',
  'cancelled',
  'timeout',
  'declined',
  'waiting',
  'conflict',
  'busy',
  'partial',
  'unknown',
  'skipped',
]);

/** 结果码是给程序读的一段短标识，与 `resultCode()` 同一条规则。 */
const RESULT_CODE_PATTERN = /^[a-z][a-z0-9._-]{0,59}$/i;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 入参归一化：处理器拿到的一定是干净的 `{ action, sessionId? }`。 */
export function normalizePluginSessionMenuInput(input: unknown): PluginSessionMenuInput | null {
  const raw = record(input);
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!action) return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  return { action, ...(sessionId ? { sessionId } : {}) };
}

/**
 * 结果归一化：`outcome` / `code`、`copyText` 与一句 `message` 会被带回客户端，其余忽略。
 *
 * `outcome` / `code` 是 `OperationOutcome`（与工具、面板动作同一套词表）：页面可以照旧
 * 只看 `message`，而远程客户端要按结果分派（`busy` 稍后再点、`declined` 换一条路）。
 * 值不认识就整条丢掉——把插件的随手字符串当结果码带回客户端，等于让调用方按假信号
 * 分支。
 *
 * `copyText` 不设长度上限——它就是用户要复制的那份内容，截断等于把功能做坏；
 * 这里只保证类型正确，长度与内容由插件负责。
 */
export function normalizePluginSessionMenuResult(input: unknown): PluginSessionMenuResult {
  const raw = record(input);
  const outcome = typeof raw.outcome === 'string' && SESSION_MENU_OUTCOMES.has(raw.outcome as OperationOutcome['outcome'])
    ? (raw.outcome as OperationOutcome['outcome'])
    : undefined;
  const code = typeof raw.code === 'string' && RESULT_CODE_PATTERN.test(raw.code.trim()) ? raw.code.trim() : undefined;
  const copyText = typeof raw.copyText === 'string' ? raw.copyText : '';
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  return {
    ...(outcome ? { outcome } : {}),
    ...(code ? { code } : {}),
    ...(copyText ? { copyText } : {}),
    ...(message ? { message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE - 1)}…` : message } : {}),
  };
}
