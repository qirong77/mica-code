import type { Disposable } from '@packages/mica-common/index.js';
import type { OperationOutcome } from '@packages/mica-diagnostics/operation.js';
import { normalizePluginNewSession, type PluginNewSession } from './PluginNewSession.js';
import { isValidPluginPanelShortcutId, shortcutStyleOf } from './PluginDesktop.js';
import type { PluginPanelShortcutStyle } from './PluginDesktop.js';

/**
 * 插件在桌面端对话右侧的**面板**（视图数据 + 动作回传）。
 *
 * 页面是构建期打的包，只有随包插件的 `desktop.jsx` 会被收录；用户装在
 * `$MICA_HOME/plugins` 的插件没有前端模块，也永远不会有。所以插件要在页面上放东西，
 * 只有一条通用路径：**插件给数据，宿主画出来**。
 *
 * 这份类型就是那份数据的形状——足够表达「读几行状态 + 几个输入框 + 几个按钮 + 一列可
 * 逐项操作的条目」，又是纯数据，能直接跨进程（app-server → 运行时 → 页面）传输。
 * 每个 section 在页面上是一块独立的可折叠卡片，插件用 `collapsed` 决定它初始是否收起。
 * 宿主不认识任何具体插件，插件也不认识 React。
 *
 * 约定：
 * - 动作只回 `{ action, key?, values? }`，插件按 id 自己分派；
 * - 每次动作之后宿主重新取一次视图，所以插件不需要回传「新视图」；
 * - 展示文本由宿主裁剪；编辑器正文超限时只读告知，不能截断后写回文件。
 */

export type PluginPanelTone = 'muted' | 'ok' | 'warn' | 'error' | 'accent';

export type PluginPanelButtonTone = 'primary' | 'default' | 'ghost' | 'danger';

/**
 * 输入框上方的紧凑摘要；每个插件最多三张，正文是纯文本。
 * id ≤64、title ≤80、summary ≤240、detail ≤600 字；每张最多三个动作。
 * id / revision / 动作 key 超长时丢弃相应条目，不截断身份或版本。
 */
export type PluginPanelCard = {
  id: string;
  title: string;
  summary?: string;
  detail?: string;
  tone?: PluginPanelTone;
  /** 内容版本（必填，最多 200 字）；内容变化时更新，用于曝光去重与动作校验。 */
  revision: string;
  actions?: PluginPanelCardAction[];
  /** 实际可见后执行一次，key 为 revision，values 带 cardId / revision。视图读取不触发。 */
  impressionAction?: string;
};

export type PluginPanelCardAction = {
  /** 处理器收到 { action: id, key?, values: { cardId, revision } }，随后宿主刷新视图。 */
  id: string;
  label: string;
  /** 原样回传（最多 200 字）；插件应编码目标与版本并在执行前校验。 */
  key?: string;
  tone?: PluginPanelButtonTone;
};

export type PluginPanelPlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/** 计划侧栏中的一条检查项。 */
export type PluginPanelPlanItem = {
  key?: string;
  label: string;
  /** 普通列表（showProgress: false）可用整行打开详情，触发面板动作并回传本行 key。 */
  action?: string;
  /** 检查项下方的验证方式或证据摘要。 */
  detail?: string;
  status: PluginPanelPlanItemStatus;
};

/**
 * 右侧面板里的计划清单。
 *
 * 适合「一条长期目标 + 若干验收条件」这类跨轮状态：宿主呈现进度、证据和底部操作。
 * 插件提供标题、状态文字、条目与动作。动作仍走面板动作通道。
 */
export type PluginPanelPlan = {
  title: string;
  /** 标题后的状态文字（如「已暂停」「执行中」）。 */
  status?: string;
  tone?: PluginPanelTone;
  defaultOpen?: boolean;
  /** 清单小节的标题；缺省是「验收进度」。 */
  itemsTitle?: string;
  /** 是否显示「已完成 / 总数」计数与进度条；缺省 true。纯清单（如记录列表、可选项）可关掉。 */
  showProgress?: boolean;
  /** 清单条目；可以为空——空时计划侧栏只画 `sections`（信息卡或 `fields` 表单），不画清单块。 */
  items: PluginPanelPlanItem[];
  actions?: PluginPanelAction[];
};

/** 「+」菜单里那一行展开的二级菜单条目（清单 `desktop.panel.submenu: true`）。 */
export type PluginPanelSubmenuItem = {
  /** 点了调用面板 `action` 的 id。 */
  action: string;
  /** 随动作原样回传（最多 200 字）：一排条目共用一个动作时靠它分辨目标。 */
  key?: string;
  label: string;
  /** 行尾的一句说明（任务首句、当前状态之类，最多 60 字）。 */
  hint?: string;
  /** 打勾：当前选中的那一项（例如当前绑定的 Thread）。 */
  selected?: boolean;
  /** 只显示、不可点（空态说明之类）。 */
  disabled?: boolean;
  tone?: PluginPanelButtonTone;
};

/**
 * 「+」菜单里一行展开的二级菜单。
 *
 * 条目是运行期的（哪些 Thread、哪些工作区），清单只能声明「这一行有二级菜单」，内容由视图给。
 */
export type PluginPanelSubmenu = {
  items?: PluginPanelSubmenuItem[];
  /** 没有可选项时的说明。 */
  note?: string;
};

/**
 * 输入框下方动作栏里的插件小标签（角色选择器旁边）。
 *
 * 用来告诉用户「这个会话当前生效着哪个插件的模式」（例如 Thread 的名字）。点了打开这个
 * 插件自己的面板；内容由视图给，清单只声明 `desktop.panel.tag: true`。只有插件允许取消
 * 这次选择时才给 `clear`（例如会话还没跑过一轮、绑定还不算生效）——宿主在标签右上角
 * 画一枚悬停才出现的 ×，点它执行 `clear` 的动作，而不是打开面板；不给就没有 ×，
 * 标签保持原来的「点开面板」语义。
 */
export type PluginPanelComposerTag = {
  label: string;
  icon?: PluginPanelIcon;
  /** 悬停说明（如「本会话的角色/模式已固定」）。 */
  title?: string;
  /** 标签右上角的 × 点了执行的动作；缺省表示这次选择不能取消。 */
  clear?: {
    /** 点了执行哪个动作（`PluginPanelActionInput.action`）。 */
    action: string;
    /** 随动作回传的 `key`（与二级菜单条目同一个意思）。 */
    key?: string;
    /** × 的悬停说明与无障碍名称；缺省由宿主按面板与标签拼。 */
    label?: string;
  };
};

/**
 * 按钮上能用的图标（单一事实来源，页面与清单校验共用）。
 *
 * 插件写不了样式，也不该自己引一套图标库：清单里只写名字，画哪一个由宿主决定。这一组
 * 是按「清单里常见的动作」挑的——增、删、改、刷新、打开、保存、关闭、确认。
 */
export const PLUGIN_PANEL_ICONS = [
  'add',
  'trash',
  'edit',
  'refresh',
  'save',
  'external',
  'close',
  'check',
  'play',
  'pause',
  'stop',
] as const;

export type PluginPanelIcon = (typeof PLUGIN_PANEL_ICONS)[number];

export function isPluginPanelIcon(value: unknown): value is PluginPanelIcon {
  return typeof value === 'string' && (PLUGIN_PANEL_ICONS as readonly string[]).includes(value);
}

/** 只读的一行「标签 — 值」（上次检查时间、上次结论、运行状态…）。 */
export type PluginPanelRow = {
  label: string;
  value?: string;
  tone?: PluginPanelTone;
  /**
   * 值是一段话或一个长路径：换行显示，不再单行省略。
   *
   * 行默认单行省略（一列状态看起来才齐），但「一句话讲清这次需求」「副本路径」这类
   * 内容被省略就等于没写——需要读完整时声明它。
   */
  wrap?: boolean;
  /**
   * 值本身是一个地址：点了交给系统浏览器打开（页面自己跳转会把应用导航走）。
   *
   * 宿主只认 `http(s)` / `mailto`，其余当普通文本；`value` 仍是显示出来的那段文字。
   */
  link?: string;
};

/** 条目上的按钮：`key` 由宿主带上，插件据此知道点的是哪一条。 */
export type PluginPanelItemAction = {
  id: string;
  /** 原样回传（最多 200 字）；计划侧栏底部按钮等没有所在条目时用它带上目标（如条目 key）。 */
  key?: string;
  /**
   * 按钮的文案，同时是它的无障碍名。
   *
   * 声明了 `icon` 之后按钮**只画图标**，这句话退回 `title` / `aria-label`：清单里每行都挂
   * 一个带字的「删除」，表格就成了一列按钮墙；一个安静的图标才是行内动作该有的重量。
   */
  label: string;
  icon?: PluginPanelIcon;
  tone?: PluginPanelButtonTone;
  disabled?: boolean;
};

/** 一列条目（频道清单、连接清单…），每条可带自己的按钮。 */
export type PluginPanelItem = {
  key: string;
  label: string;
  value?: string;
  tone?: PluginPanelTone;
  actions?: PluginPanelItemAction[];
};

/**
 * 表格的一列。
 *
 * `grow` 给「会长的那一列」（名称、地址）：其余列按内容宽度，它吃掉剩下的空间。没有
 * 列宽像素值——面板只有 340px 的抽屉和半个窗口两种宽度，写死的像素在另一种上必然错。
 */
export type PluginPanelTableColumn = {
  key: string;
  label: string;
  grow?: boolean;
  /**
   * 这一列画行尾的操作按钮（`row.actions`）。
   *
   * 按钮落在第几列由插件决定：机器清单里「操作」排在两列勾选之前，别处可能放在最后。
   * 不声明任何一列时宿主补一列到最右——只有编辑/删除而没有勾选的表不必写这一项。
   */
  actions?: boolean;
};

/**
 * 表格里的一格。
 *
 * 三种形态：纯文本（可带语气色）、可点的链接、勾选框。勾选框不是「一个动作」而是**一格的
 * 状态**，所以它带自己的 `action`：切换时宿主用这个动作提交，带上行的 `key`、`values.check`
 * 与 `values.column`。这样同一张表里两列勾选框不需要插件自己猜点的是哪一列。
 */
export type PluginPanelTableCell = {
  text?: string;
  /**
   * 第二行说明（地址、路径、上次连接的时间）：比 `text` 小一档、退一档颜色。
   *
   * 一格里塞不下两件事时用它，而不是把两件事拼成一行——窄容器里拼出来的那一行会被
   * 截断在奇怪的位置，读的人分不清哪个是名称、哪个是地址。
   */
  sub?: string;
  tone?: PluginPanelTone;
  link?: string;
  check?: { checked: boolean; action: string; disabled?: boolean };
};

export type PluginPanelTableRow = {
  key: string;
  /** 按列 key 给格子；没给的列画空。 */
  cells: Record<string, PluginPanelTableCell>;
  /** 行尾的操作按钮（编辑、删除…），与条目上的 `actions` 同形。 */
  actions?: PluginPanelItemAction[];
};

/**
 * 一张表格：清单类内容（机器清单、频道清单）的唯一形状。
 *
 * 为什么不是「更多条目」：条目是「标签 — 一个值 + 一排按钮」，几列并列的事实（名称 / 地址 /
 * 状态 / 勾选）塞进去只能靠拼字符串对齐，窄容器里一换行就全散。表格由宿主排版，列是对齐的。
 */
export type PluginPanelTable = {
  columns: PluginPanelTableColumn[];
  rows: PluginPanelTableRow[];
};

/** 输入框：值随同一次动作一起回传，插件负责把它落到自己的状态里。 */
export type PluginPanelField = {
  key: string;
  label: string;
  /**
   * 输入框类型。
   *
   * `password` 是密文输入（带眼睛按钮切明文）：口令、Token 这类值不该以明文出现在
   * 面板上——它会被截图、被旁人看到，也不该因为「面板只有 text / number 两种」就让
   * 插件自己发明一个 `type: 'secret'` 的私有约定。
   *
   * `select` 是一组互斥取值（认证方式、协议这类），渲染成一条 TAB：选项少、全部摆在
   * 明面上点一次就到，也不像原生下拉那样和旁边的输入框差一截高度。
   *
   * `switch` 是一个开关，取值只能是字符串 `'true'` / `'false'`（与插件设置里 switch
   * 的约定一致，宿主只翻转这两个值）。
   *
   * `list` 是一列同类条目（仓库路径、可改目录…）：`value` 用换行分隔每一项，宿主渲染成
   * 可增删的列表行（模板字段 `disabled` 时按列表项展示）；提交回 `values` 的仍是同一个
   * 换行分隔字符串。
   */
  type?: PluginPanelFieldType;
  /**
   * 模板字段：只读展示，不给编辑。
   *
   * 宿主把 `value` 画成一只禁用的输入框（多行原样铺开，不改写、不进草稿，也不随动作
   * 提交）；插件用它把「已经定下来的内容」按表单的样子摆出来，而不是另写一段正文。
   * `label` 可以省略（正文类字段靠分区标题说明）。
   */
  disabled?: boolean;
  value?: string;
  placeholder?: string;
  hint?: string;
  /** `type: 'select'` 的候选值；其它类型忽略。 */
  options?: PluginPanelFieldOption[];
  /**
   * 行尾的提交按钮：「填一个，加一条」这类表单。
   *
   * 声明它之后这一行变成 **输入框 + 按钮** 的同一行，输入框不再单独占一个带标签的
   * 设置行（标签退成 placeholder 与无障碍名），按钮提交的就是这份字段值。清单类分区的
   * 「添加」都该长这样：写一项、加一项，是一个动作，不是两个。
   */
  action?: PluginPanelFieldAction;
};

/** 字段行尾那个提交按钮。 */
export type PluginPanelFieldAction = {
  /** 点它时提交的动作 id；`values` 里带着同分区所有字段的当前值。 */
  id: string;
  label: string;
  icon?: PluginPanelIcon;
  tone?: PluginPanelButtonTone;
  disabled?: boolean;
};

export type PluginPanelFieldOption = {
  value: string;
  label: string;
};

/** `PluginPanelField.type` 的取值（单一事实来源，归一化与界面共用）。 */
export const PLUGIN_PANEL_FIELD_TYPES = [
  'text',
  'number',
  'password',
  'select',
  'switch',
  'list',
] as const;

export type PluginPanelFieldType = (typeof PLUGIN_PANEL_FIELD_TYPES)[number];

export function isPluginPanelFieldType(value: unknown): value is PluginPanelFieldType {
  return typeof value === 'string' && (PLUGIN_PANEL_FIELD_TYPES as readonly string[]).includes(value);
}

export type PluginPanelAction = PluginPanelItemAction & { hint?: string };

export type PluginPanelSection = {
  title?: string;
  /**
   * 标题下面的一行说明（「评审只读提交」这类）。弹窗形态里在分区标题下方，抽屉形态里
   * 是折叠卡片标题右侧的 meta。它不占正文，所以没有条目的空态照常画。
   */
  subtitle?: string;
  /**
   * 一块正文：会换行、保留段落（需求描述、结论这类「一段话」）。
   *
   * 与 `rows` 的分工：行是「标签 — 一个值」，正文字段没有标签、也不该被单行省略。
   * 排在 `rows` 之上。
   */
  text?: string;
  /**
   * 一块 **Markdown 正文**：需求描述、角色文档这类本身按 Markdown 写的整篇文章。
   *
   * 与 `text` 的分工：`text` 只换行、不做语法解释（模型随手写的一段中文）；`markdown`
   * 按标题 / 列表 / 表格排版，适合插件手里本来就是 Markdown 的内容——否则面板上只能看到
   * 一堆 `- ` 与 `|` 的原样字符。两者互斥，同时给时按 `markdown` 画。
   */
  markdown?: string;
  /**
   * 一块**就地可编辑的正文**（角色文档、项目约定这类整篇文件）。
   *
   * 只读时按原样显示 `value`（**不做 Markdown 渲染**：编辑器里看到的就是磁盘上那份文本，
   * 光标落在哪一行就是文件里的哪一行），点「编辑」后在同一个面板里换成文本框，保存时把
   * 整篇正文回给 `action`。
   *
   * 与 `markdown` / `text` 的分工：那两块是给用户读的，这一块是给用户改的。正文上限比
   * `markdown` 高一档（`MAX_EDITOR_TEXT`），超长时宿主只读告知，不提供截断后的编辑内容。
   */
  editor?: PluginPanelEditor;
  /**
   * 默认收起。宿主把每个 section 画成一块可折叠的卡片（点标题展开/收起），
   * 这里只决定它**第一次**出现时是展开还是收起；之后跟随用户的操作。
   */
  collapsed?: boolean;
  /** 只读行；与 `fields` / `actions` 一起用时排在它们上面。 */
  rows?: PluginPanelRow[];
  /** 条目列表；为空时显示 `empty`。 */
  items?: PluginPanelItem[];
  /** 表格；排在条目下面（两者一般只用一种）。 */
  table?: PluginPanelTable;
  empty?: string;
  /** 输入框；当前值由插件给，动作之后重新取视图。 */
  fields?: PluginPanelField[];
  /**
   * 字段改完自动生效：声明后宿主在输入停顿约 0.5s 时用这个动作提交整块字段值，
   * 不需要用户再点按钮。设置类 section 用它，动作类 section 留空。
   */
  commit?: string;
  /** 按钮，成组渲染在 section 底部。 */
  actions?: PluginPanelAction[];
};

/**
 * 就地编辑器：一块正文 + 一个「编辑 → 改 → 保存」的回路。
 *
 * 为什么要它而不是让插件 `openPath` 打开宿主的文件视图：面板里要改的往往只是「这一段
 * 结论写错了」。跳到文件视图意味着离开当前上下文、丢掉面板位置，改完还得再跳回来。整篇
 * 文件编辑器该留给真正在改代码的场景。
 */
export type PluginPanelEditor = {
  /** 保存时提交的动作 id；正文通过 `PluginPanelActionInput.text` 原样回传。 */
  action: string;
  /** 当前正文（原样文本，不渲染 Markdown）。 */
  value: string;
  /** 编辑入口的文案，默认「编辑」。 */
  editLabel?: string;
  /** 保存按钮的文案，默认「保存」。 */
  saveLabel?: string;
  placeholder?: string;
  /** 只读：只显示正文，不给编辑入口。 */
  readOnly?: boolean;
};

export type PluginPanelView = {
  title: string;
  subtitle?: string;
  /** 标题右侧那一段状态（「轮询中」「已停止」）。 */
  status?: { label: string; tone?: PluginPanelTone };
  /**
   * 输入框上方那条常驻状态（「SSH · 已启用 · prod」）。
   *
   * 与 `status` 的分工：那个画在面板自己的标题栏里，只在面板打开时看得到；这一条是
   * **关着面板也要看见**的事实（某个能力现在是否生效、连着哪台机器）。宿主把它画在
   * 快捷按钮那一行，所以插件停用或功能关闭时应当不返回它，而不是返回一条空字符串。
   */
  statusBar?: PluginPanelStatusBar;
  /** 右侧计划面板的进度和操作。 */
  plan?: PluginPanelPlan;
  /** 「+」菜单那一行展开的二级菜单（清单 `desktop.panel.submenu: true` 时使用）。 */
  submenu?: PluginPanelSubmenu;
  /** 输入框下方动作栏里的小标签（清单 `desktop.panel.tag: true` 时使用）。 */
  tag?: PluginPanelComposerTag;
  /** 常驻在快捷按钮上方的摘要卡片，无需额外清单开关。 */
  cards?: PluginPanelCard[];
  sections?: PluginPanelSection[];
  /**
   * 给快捷按钮用的悬浮菜单内容，按 key 取（`desktop.panel.shortcuts[].menu` 指向这里）。
   *
   * 菜单条目往往是**运行期才确定**的：这次的开发副本、这台机器上已配置的通道、当前打开
   * 的工作区。清单是磁盘上的静态文件，写不出这些；所以清单只声明「这个按钮是个菜单、
   * 取哪一块」，具体条目由插件在视图里给。宿主因此可以在按钮上悬停时取一次视图。
   */
  /**
   * 快捷按钮悬停时展开的那一块：**一份数据，按列摆**。
   *
   * 与清单里的 `shortcut.items` 分工不同：`items` 是一组动作（同步 / 设置…），这里是
   * 「这个会话此刻有哪些分支、哪些环境地址」这类会变的事实——一列文字里认不出哪段是项目、
   * 哪段是分支，列对齐才读得快。行本身可点，点一行等于执行它的 `action`。
   */
  menus?: Record<string, PluginPanelMenu>;
  /**
   * 运行期给出的快捷按钮，追加在清单 `desktop.panel.shortcuts` 之后。
   *
   * 清单是磁盘上的静态文件，写不出「这一轮需要哪几个按钮」——模型刚给用户准备好的入口、
   * 刚认领的开发副本、刚连上的机器都属于这类。清单只声明 `dynamicShortcuts: true`
   * （「这个面板会给按钮，数量不定」），具体是哪几个由视图现说。宿主把它们与清单里的
   * 按钮画在同一排，所以两者共用一套形状，只有两点额外约定：`id` 必填（视图按 id 给
   * `shortcutStates`，宿主也靠它去重），`key` 是点它时随动作回传的 `key`。
   *
   * 与 `menus` 的分工：`menus` 是清单里某个按钮悬停展开的**一层菜单**，这里是**按钮本身**。
   * 一个按钮是一条最常用的动作时才配站在这一排；更多动作收进 `menus`。
   */
  shortcuts?: PluginPanelViewShortcut[];
  /** 按清单中快捷按钮的 id 提供当前状态。 */
  shortcutStates?: Record<string, PluginPanelShortcutState>;
};

/**
 * 视图给出的一枚快捷按钮：比清单里那份窄，只有「点了做什么」三种落点。
 *
 * `id` 在视图里必填（清单里可选）：同一块面板的按钮会随视图刷新反复下发，宿主按 id 认
 * 「还是那一个按钮」，否则每一次刷新都等于换了一批按钮，点击中的那颗会闪。
 *
 * `menu` 与清单里的 `shortcuts[].menu` 同一个意思：悬停/点击展开一层由视图的 `menus` 现给的
 * 条目（按 key 取）。运行期给的按钮也可以带 `menu`——「当前选中的需求」这种入口只有运行期
 * 才知道叫什么名字，条目本来也随状态变，放进清单是写不出来的。
 */
export type PluginPanelViewShortcut = {
  id: string;
  label: string;
  /** 点了执行哪个动作（`PluginPanelActionInput.action`）；与 `section` / `menu` 至少给一个。 */
  action?: string;
  /** 点了打开面板并展开同名分区；与 `action` / `menu` 至少给一个。 */
  section?: string;
  /**
   * 悬停/点击展开视图 `menus[menu]` 那一层菜单；与清单里的 `shortcuts[].menu` 同一份形状。
   *
   * 只给 `menu` 不给 `action`/`section` 时：悬停或点击都展开菜单，不执行动作。
   */
  menu?: string;
  /**
   * 点它时随动作一起回传的 `key`（`PluginPanelActionInput.key`）。
   *
   * 一个处理器服务一排按钮时动作 id 会重复（都是 `run`），靠这个 key 分辨点的是哪个。
   */
  key?: string;
  /** 外观（图标 / 强调色 / 形状 / 纯图标）。与清单按钮共用同一份规格。 */
  style?: PluginPanelShortcutStyle;
  /** 悬停时显示的轻量预览；底部动作仍回到这个快捷按钮自己的 action。 */
  preview?: PluginPanelShortcutPreview;
};

export type PluginPanelStatusBar = {
  label: string;
  tone?: PluginPanelTone;
  /** 右侧的一行补充（主机、模式）。 */
  detail?: string;
  /**
   * 点这颗状态时打开哪一块分区（分区 `title`）。不给就打开面板的第一块。
   *
   * 状态行回答「现在是哪台机器」，接下来自然会有人想看「还能切到哪台」——那就该进面板，
   * 而不是让插件在状态行里再摊开一份清单。
   */
  section?: string;
};

export type PluginPanelShortcutState = {
  badge?: string;
  disabled?: boolean;
  disabledReason?: string;
};

/**
 * 一个菜单条目：点了交给插件的哪个动作、带哪个 key。
 *
 * `detail` 是条目右侧的一行补充（基线分支、会话状态），纯展示，不参与匹配。
 */
export type PluginPanelMenu = {
  columns: PluginPanelTableColumn[];
  rows: PluginPanelMenuRow[];
  /**
   * 没有可选项时说明为什么。
   *
   * 空菜单原本只有一句宿主的「暂时没有可选项」，而插件明明知道原因（记下的目标目录已经不
   * 在了、这条会话还没记过）。这句话由插件给，宿主不猜。
   */
  note?: string;
};

export type PluginPanelMenuRow = {
  /** 一行的标识（表格里唯一即可），点击时原样回给插件的 `action`。 */
  key: string;
  action: string;
  cells: Record<string, PluginPanelTableCell>;
};

export type PluginPanelActionInput = {
  /** 被点的按钮 id（`PluginPanelAction.id` / `PluginPanelItemAction.id`）。 */
  action: string;
  /** 条目动作所属的条目 key（`PluginPanelItem.key`）。 */
  key?: string;
  /** 同一次动作里，面板上所有输入框的值。 */
  values?: Record<string, string>;
  /**
   * 就地编辑器提交的整篇正文（`PluginPanelEditor.action`）。
   *
   * 单独一条通道而不是塞进 `values`：`values` 是「一行状态」，每个值 2000 字上限；整篇
   * 文档是另一个量级的东西，混在一起会让「这条动作该带多大的正文」变成猜的。
   */
  text?: string;
};

/**
 * 动作可以回一句给用户的话。
 *
 * 说「这个动作做不了，因为…」时用它：`ctx.ui.notice()` 在常驻宿主里只落进 notice
 * 记录，用户点完按钮往往看不到任何反应；把原因放这里，页面会紧挨着按钮显示一次。
 */
/**
 * 动作的回包：一句话 + 两种「跨出面板一步」的效果。
 *
 * - `compose` —— 把这段文本放进当前会话的输入框，**不发送**。用户还能改、能删，按回车才
 *   算数。需要模型「先看一眼再决定发不发」的时候用它，比直接投递更可控。
 * - `newSession` —— 新开一个会话，把这段提示词作为它的第一条消息发出去。
 * - `dialog` —— 弹一张只读表格（链接清单、对照表这类）。宿主管渲染，插件给数据。
 * - `openPath` —— 让宿主把这个文件在应用里打开（文件视图的编辑器就位）。面板只有 340px，
 *   超过一屏的正文（插件自己的配置、随包分发的 skill）在那里既看不清也改不动；编辑器是
 *   宿主已有的能力，插件只声明「打开哪个文件」。
 * - `openExternal` —— 让系统浏览器打开一个地址（表格里整行就是「打开这一条」时用）。
 */
export type PluginPanelActionResult = Partial<OperationOutcome> & {
  message?: string;
  compose?: string;
  /** Insert a command before the current draft, preserving the text already typed. */
  composePrefix?: boolean;
  /**
   * 这次动作没有消费掉表单里正在填的内容：刷新视图时保留用户已经敲进去的字段值。
   *
   * 默认行为是「动作完成 → 表单回到视图给的初值」，因为它多半是一次提交（连接、保存、新建）。
   * 但有两类动作不该这样：输入停顿后的自动提交（`commit`，它只是把草稿同步给插件），以及
   * 提交失败（用户要改一个字段再试一次）。没这个开关时失败会把口令这类**视图永不回填**的
   * 输入直接抹掉——用户看到的是「刚输入的字自己没了」。
   */
  keepDrafts?: boolean;
  /**
   * 动作成功后不要自动打开这个插件的面板。
   *
   * 「+」菜单里二级菜单的一行（`desktop.panel.submenu`）执行成功后，宿主默认会打开面板看
   * 结果（例如新建表单）；只是切换选中项这类动作（如绑定一个已有的 Thread）回
   * `openPanel: false`，只执行动作、不弹侧栏。
   */
  openPanel?: boolean;
  /**
   * 在**另一个会话**里跑这段提示词（形状与配置页动作共用，见 `PluginNewSession`）。
   *
   * 面板里点一个按钮就开一个会话（例如「复盘」不该污染当前这轮对话）有两种做法：插件自己
   * 起一个子会话进程，或者把「要跑什么」交给宿主。后者才是通用能力——建会话、绑角色、
   * 起进程、把新页签摆到用户眼前都是宿主的事，插件只声明意图。
   */
  newSession?: PluginNewSession;
  dialog?: PluginPanelDialog;
  openPath?: PluginPanelOpenPath;
  /**
   * 让宿主用系统浏览器打开一个地址。
   *
   * 表格里的链接本来就能点（格子给 `link`），但快捷菜单的行是整行一个动作：这时插件需要
   * 「这一行 = 打开这个地址」的表达，否则要么整行点不动，要么得在菜单里再塞一个链接按钮。
   */
  openExternal?: string;
  openReview?: PluginPanelOpenReview;
  /**
   * 让宿主打开**这个插件自己的整页**（清单 `desktop.page`）。
   *
   * 面板是「一眼看几行状态」的地方；插件的正事（多份档案、时间轴、看板）在整页里。
   * 插件只声明意图，宿主按 id 打开同一份页面（随包插件是 `desktop.jsx`，声明了
   * `desktop.page.static` 的是插件目录里那几份静态文件），所以插件不必自己拼地址，
   * 也不必知道运行期 id 带没带 `user.` 前缀。
   */
  openPage?: PluginPanelOpenPage;
};

/**
 * 打开插件整页时带的东西。
 *
 * `pluginId` 省略就是「这块面板所属的插件」——插件通常只为自己开页面，写出来反而要
 * 复述一个运行期才定下来的 id。`search` 是给页面的初始查询参数（页面自己读回来），
 * 让「从这个按钮直达那一块」可以是一个真地址。
 */
export type PluginPanelOpenPage = {
  pluginId?: string;
  search?: Record<string, string>;
};

/**
 * 让宿主在应用里打开一个文件。
 *
 * 路径是插件自己算出来的绝对路径（插件数据目录、随包资源落盘位置），宿主只负责打开，
 * 不猜它属于谁。`line` 用来落到某一行，编辑长文件时省一次滚动。
 *
 * `focus` 让宿主只画编辑器、把文件树与 Git 面板收起来：插件打开的是它自己的一份配置
 * 或规则，用户此刻要的是改这一份文件，不是逛工作区。不给就按普通打开（带侧栏）。
 */
export type PluginPanelOpenPath = {
  path: string;
  line?: number;
  focus?: boolean;
};

/**
 * 让宿主打开一次**分支评审**：`head` 相对 `base` 的改动，盖满整窗的评审视图，
 * 左边文件、右边 diff。
 *
 * 和 `openPath` 的分工：`openPath` 打开一个文件给人改，`openReview` 打开一段改动的审阅
 * 视图给人看。插件只知道「哪个仓库、哪条分支、比哪条基线」——怎么摆页签、缓存、渲染 diff
 * 是宿主的事，插件不碰。
 *
 * 宿主只读提交、不切工作区：评审别人的分支不会把评审人自己的未提交改动混进来，也不会
 * 改变当前会话的工作目录。`head` 缺省是那个目录当前检出的分支。
 */
export type PluginPanelOpenReview = {
  /** 要评审的仓库目录（通常是一份开发副本）。 */
  cwd: string;
  /** 对比基线；不给就按仓库自己的主分支解析（origin/HEAD → main → master）。 */
  base?: string;
  /** 要评审的分支；不给就取那个目录当前检出的分支。 */
  head?: string;
  /** 界面上显示的名字（`项目 · 分支`），缺省用目录名。 */
  label?: string;
};

/**
 * 弹窗表格里的一个格子。
 *
 * `link` 是给宿主的信号：这一格可以点，点了用系统浏览器打开（页面自己不做跳转）。插件
 * 不该把一段「点这里」的说明当链接传进来——宿主只认 `http(s)` / `mailto`，其余当普通文本。
 */
export type PluginPanelDialogCell = {
  text: string;
  link?: string;
  tone?: PluginPanelTone;
};

/**
 * 弹窗里的一段二维码。
 *
 * 插件只给**内容**（手机链接这种一段地址），编码、尺寸与留白都归宿主：插件不该为了画一个
 * 码自带编码器，也不该把渲染结果（SVG / data URL）当数据传过来——那既跨不进这份类型的
 * 语义，也让宿主管不了它在亮色/暗色下的对比度。
 */
export type PluginPanelDialogQr = {
  /** 二维码承载的文本，通常是可以直接打开的链接。 */
  value: string;
  /** 码下面的一句说明（扫完会发生什么）。 */
  caption?: string;
};

/**
 * 弹窗底部的「去配置」按钮：点了打开这个插件自己的设置页。
 *
 * 「还没配好」这类弹窗不该只写一句「去插件页面配置」就把人撂在那儿——插件知道该去哪一页，
 * 宿主知道怎么打开它，两边各出自己那一半，用户不用自己找。
 */
export type PluginPanelDialogConfigure = {
  label?: string;
};

/**
 * 弹窗底部的「打开面板」按钮：这个插件自己的抽屉 / 弹窗面板。
 *
 * 弹窗只回答最常问的那一件事（手机访问就是一张二维码），细节（首次部署、测试、
 * 条目管理）仍在面板里。两者接上之后，插件不必在弹窗里重画一遍面板，用户也不用
 * 去猜「那块面板从哪里打开」。
 */
export type PluginPanelDialogPanel = {
  label?: string;
};

/**
 * 弹窗底部的一颗按钮。
 *
 * 只给「点它做什么」，不写样式：`tone` 与面板里的动作按钮同一套（`primary` / `default` /
 * `danger`），`icon` 取清单图标表那张 lucide 名字表。点了宿主把 `action` + `key` 交回插件
 * 的 `action` 处理器——和面板里的按钮同一条通路，所以插件不需要为弹窗另写一套分发。
 *
 * 为什么需要它：弹窗常常是「一段说明 + 几个可选做法」（这个页面要看 / 这段放回输入框 /
 * 干脆开个会话）。只有只读内容时用户得关掉弹窗再去找另一颗按钮，而那一步正是插件已经
 * 知道答案的事。
 */
export type PluginPanelDialogAction = {
  /** 交给插件动作处理的 id（`PluginPanelActionInput.action`）。 */
  id: string;
  /** 同一次点击的定位键（`PluginPanelActionInput.key`）：一排同类按钮靠它分辨。 */
  key?: string;
  label: string;
  icon?: string;
  tone?: PluginPanelButtonTone;
  disabled?: boolean;
};

/**
 * 一张插件声明的只读表格弹窗。
 *
 * 为什么是表格而不是「更多行」：链接清单要的是对齐的列（类型 / 地址 / 备注），一行
 * 「标签 — 值」说不清哪一列是什么。插件仍然只给纯数据，宿主负责排版、省略超长链接、
 * 以及把 `link` 交给系统浏览器。
 */
export type PluginPanelDialog = {
  title: string;
  subtitle?: string;
  /**
   * 弹窗正文：一段会换行的纯文本（需求描述、结论这类不适合塞进格子的内容）。
   *
   * 表格的格子是单行省略的——给链接清单对得很齐，但放过一段话只会剩一行省略号。
   * 所以正文单独成一栏，表格可以没有：只有正文时它就是一个只读的文字弹窗。
   */
  text?: string;
  /** 一段二维码（手机链接这类「扫一下就走」的内容）；表格与正文也都可以没有。 */
  qr?: PluginPanelDialogQr;
  /** 列标题；行里的单元格按顺序对齐到这里（没有表格时两者都可以省掉）。 */
  columns?: string[];
  rows?: PluginPanelDialogCell[][];
  /** 表格下面的一句说明（「还没填」时指向去哪里填）。 */
  note?: string;
  /** 底部多一个「去配置」按钮，打开这个插件自己的设置页。 */
  configure?: PluginPanelDialogConfigure;
  /** 底部多一个「打开面板」按钮，打开这个插件自己的面板。 */
  panel?: PluginPanelDialogPanel;
  /** 底部的动作按钮（最多 3 颗）：点了回到插件自己的 `action` 处理器。 */
  actions?: PluginPanelDialogAction[];
  /**
   * 正文按 Markdown 排版（标题、列表、表格）。
   *
   * 与 `text` 分工：`text` 是「一段话」，只换行、不解释语法（模型随手写的中文）；模型手里
   * 本来就是 Markdown（一轮检查结论、一份清单）时用 `markdown`，宿主用对话区那套渲染。
   * 两者互斥，同时给时按 `markdown` 画。
   */
  markdown?: string;
};

/** 快捷按钮悬停时的轻量预览，复用弹窗的只读内容结构。 */
export type PluginPanelShortcutPreview = Pick<
  PluginPanelDialog,
  'title' | 'subtitle' | 'text' | 'markdown' | 'columns' | 'rows' | 'note' | 'actions'
>;

export type PluginPanelViewInput = {
  /** 当前会话的角色名（`$MICA_HOME/role/<name>.md`；内置默认是 `default`）。 */
  role: string;
};

/**
 * 插件注册的面板处理器。
 *
 * `view` 会被反复调用（打开面板、每次动作之后、页面轮询时），所以它必须**廉价**：
 * 只读自己缓存的状态，不要在这里跑外部命令或请求模型——那些属于动作或插件的定时器。
 */
export type PluginPanelHandler = {
  view(input: PluginPanelViewInput): PluginPanelView | Promise<PluginPanelView>;
  action(
    input: PluginPanelActionInput,
  ): void | PluginPanelActionResult | Promise<void | PluginPanelActionResult>;
};

export type PluginPanelRegistration = Disposable & {
  pluginId: string;
};

/**
 * 进程内的面板登记表。
 *
 * 一个插件最多一块面板（`ctx.desktop.panel()` 再调用会替换上一块），因为「对话右侧」
 * 只有一条位置：多块面板就变成插件之间的版面竞争，而那需要插件排序、折叠、互斥等一整套
 * 规则——真需要时再设计，现在不假装支持。
 */
export class PluginPanelRegistry {
  private readonly handlers = new Map<string, PluginPanelHandler>();

  add(pluginId: string, handler: PluginPanelHandler): PluginPanelRegistration {
    this.handlers.set(pluginId, handler);
    return {
      pluginId,
      dispose: () => {
        if (this.handlers.get(pluginId) === handler) this.handlers.delete(pluginId);
      },
    };
  }

  get(pluginId: string): PluginPanelHandler | null {
    return this.handlers.get(pluginId) ?? null;
  }

  ids(): string[] {
    return [...this.handlers.keys()];
  }
}

/* -------------------------------------------------------------- 视图归一化 */

const MAX_TEXT = 400;
/** 一块正文：需求描述这类「一段话」的上限，比一行的 400 字宽。 */
const MAX_SECTION_TEXT = 4000;
/**
 * 一块 Markdown 正文的上限：角色文档这种整篇 markdown 也在这一档。
 *
 * 比纯文本宽一个量级（按字符算，中文 role 文档四万多字符），但仍然有上限——面板每几秒
 * 取一次视图，这条通道不该被用来搬整个文件。
 */
const MAX_SECTION_MARKDOWN = 80_000;
/**
 * 就地编辑器里的整篇正文：比 `markdown` 再宽一档。
 *
 * 它要能装下「一份角色文档」（实测九万多字符），而且**改完还要回传**——所以这里不是
 * 「显示到哪算哪」的裁剪，而是「超了就甭提供编辑器」的硬门槛：插件拿到的 `value` 一旦被
 * 截断，保存就把文件改短了。读取超限时只读告知，提交超限时显式拒绝。
 */
export const MAX_EDITOR_TEXT = 200_000;
const MAX_ROWS = 40;
const MAX_ITEMS = 40;
const MAX_TABLE_COLUMNS = 8;
const MAX_TABLE_ROWS = 40;
const MAX_TABLE_CELL = 120;
const MAX_ROW_ACTIONS = 4;
const MAX_FIELDS = 12;
/** 模板字段（`disabled`）的 `value` 上限：一份已经写好的正文，比一行状态宽。 */
const MAX_FIELD_VALUE = 4000;
const MAX_FIELD_OPTIONS = 8;
const MAX_ACTIONS = 8;
const MAX_SECTIONS = 12;
const MAX_DIALOG_COLUMNS = 6;
const MAX_DIALOG_ROWS = 50;
const MAX_DIALOG_TEXT = 4000;
const MAX_SHORTCUT_PREVIEW_MARKDOWN = 8000;
/** 弹窗底部的动作按钮：一个「说明 + 几个做法」的弹窗给到三颗就够，再多该开面板。 */
const MAX_DIALOG_ACTIONS = 3;
const MAX_MENUS = 6;
const MAX_MENU_ITEMS = 20;
const MAX_MENU_KEY = 200;
const MAX_MENU_COLUMNS = 5;
const MAX_ACTION_ID = 64;
const MAX_SHORTCUT_STATES = 40;
const MAX_SHORTCUT_BADGE = 12;
const MAX_SHORTCUT_DISABLED_REASON = 200;
/** 视图给出的快捷按钮：一排按钮的上限（再多就把输入框上方的空间吃完了）。 */
const MAX_VIEW_SHORTCUTS = 8;
const MAX_VIEW_SHORTCUT_LABEL = 24;
const MAX_CARDS = 3;
const MAX_CARD_ACTIONS = 3;
const MAX_PLAN_ITEMS = 30;
const MAX_SUBMENU_ITEMS = 12;
/** 弹窗里的一格：链接地址可以很长（带查询串的分享链接），但仍然有上限。 */
const MAX_CELL_LINK = 2000;
/** 提示词整段回传的上限：它是一段给模型看的正文，不是一行状态。 */
const MAX_PROMPT = 20_000;
/** 打开文件只传路径，上限只是别让插件把整份正文塞进这条通道。 */
const MAX_PATH = 4096;

const TONES: readonly PluginPanelTone[] = ['muted', 'ok', 'warn', 'error', 'accent'];
const BUTTON_TONES: readonly PluginPanelButtonTone[] = ['primary', 'default', 'ghost', 'danger'];
const PLAN_ITEM_STATUSES: readonly PluginPanelPlanItemStatus[] = ['pending', 'in_progress', 'completed', 'failed'];

function text(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * 整篇正文：原样保留（不 trim、不补省略号），超长直接截断。
 *
 * 仅用于只读展示；会写回文件的编辑器正文另行校验，不能使用裁剪后的内容。
 */
function verbatim(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function tone(value: unknown): PluginPanelTone | undefined {
  return TONES.includes(value as PluginPanelTone) ? (value as PluginPanelTone) : undefined;
}

function buttonTone(value: unknown): PluginPanelButtonTone | undefined {
  return BUTTON_TONES.includes(value as PluginPanelButtonTone)
    ? (value as PluginPanelButtonTone)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 同一块里出现重复 key 时只留第一个。
 *
 * 插件是自己写的代码，拼一份列表时带上重复 key（两次 `map` 拼起来、循环里没换 id）很常见。
 * 重复 key 会让 React 复用错节点，也让「动作回包里 key 指哪一行」变得没定义——在归一化
 * 这一层挡掉，页面就不必自己防。
 */
function uniqueBy<T>(entries: T[], keyOf: (entry: T) => string): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const entry of entries) {
    const key = keyOf(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  return kept;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function actionOf(input: unknown): PluginPanelAction | null {
  const raw = record(input);
  const id = text(raw.id, 64);
  const label = text(raw.label, 32);
  if (!id || !label) return null;
  const hint = text(raw.hint, 200);
  const key = text(raw.key, 200);
  return {
    id,
    label,
    ...(key ? { key } : {}),
    ...(isPluginPanelIcon(raw.icon) ? { icon: raw.icon } : {}),
    ...(buttonTone(raw.tone) ? { tone: buttonTone(raw.tone) } : {}),
    ...(raw.disabled === true ? { disabled: true } : {}),
    ...(hint ? { hint } : {}),
  };
}

function itemOf(input: unknown): PluginPanelItem | null {
  const raw = record(input);
  const key = text(raw.key, 200);
  const label = text(raw.label, 120);
  if (!key || !label) return null;
  const value = text(raw.value, 200);
  const actions = list(raw.actions)
    .slice(0, MAX_ACTIONS)
    .map((entry) => actionOf(entry))
    .filter((entry): entry is PluginPanelAction => entry !== null)
    .map(({ hint: _hint, ...action }) => action);
  return {
    key,
    label,
    ...(value ? { value } : {}),
    ...(tone(raw.tone) ? { tone: tone(raw.tone) } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}

function fieldOf(input: unknown): PluginPanelField | null {
  const raw = record(input);
  const key = text(raw.key, 64);
  const disabled = raw.disabled === true;
  const label = text(raw.label, 40);
  // 只读模板字段可以没有标签：这块内容已经由分区标题说明（`## 运行路径` 这类）。
  if (!key || (!label && !disabled)) return null;
  const hint = text(raw.hint, 200);
  const placeholder = text(raw.placeholder, 120);
  const declared = isPluginPanelFieldType(raw.type) ? raw.type : 'text';
  // 选项只在 select 上有意义：别的类型带着一份 options 只会让调用方以为它们会被渲染。
  const options =
    declared === 'select'
      ? list(raw.options)
          .slice(0, MAX_FIELD_OPTIONS)
          .map((entry) => {
            const option = record(entry);
            const value = text(option.value, 64);
            return value ? { value, label: text(option.label, 40) || value } : null;
          })
          .filter((entry): entry is PluginPanelFieldOption => entry !== null)
      : [];
  // 一个没有选项的 select 在页面上是个点不动的下拉：退回普通文本框，至少还能输。
  const type = declared === 'select' && options.length === 0 ? 'text' : declared;
  // 行尾按钮只对单行输入有意义：选项条与开关自己就是「改完即生效」，再挂一个提交按钮
  // 等于让同一个动作有两条路径。
  const rawAction = record(raw.action);
  const actionId = text(rawAction.id, 64);
  const actionLabel = text(rawAction.label, 32);
  const inlineAction: PluginPanelFieldAction | null =
    (type === 'text' || type === 'number') && actionId && actionLabel
      ? {
          id: actionId,
          label: actionLabel,
          ...(isPluginPanelIcon(rawAction.icon) ? { icon: rawAction.icon } : {}),
          ...(buttonTone(rawAction.tone) ? { tone: buttonTone(rawAction.tone) } : {}),
          ...(rawAction.disabled === true ? { disabled: true } : {}),
        }
      : null;
  return {
    key,
    label,
    type,
    ...(disabled ? { disabled: true } : {}),
    ...(raw.value === undefined || raw.value === null
      ? {}
      : { value: text(String(raw.value), disabled || type === 'list' ? MAX_FIELD_VALUE : 200) }),
    ...(placeholder ? { placeholder } : {}),
    ...(hint ? { hint } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(inlineAction ? { action: inlineAction } : {}),
  };
}

function tableCellOf(input: unknown): PluginPanelTableCell | null {
  const raw = record(input);
  const checkRaw = record(raw.check);
  const checkAction = text(checkRaw.action, 60);
  if (checkAction) {
    return {
      check: {
        checked: checkRaw.checked === true,
        action: checkAction,
        ...(checkRaw.disabled === true ? { disabled: true } : {}),
      },
    };
  }
  const body = text(raw.text, MAX_TABLE_CELL);
  const link = text(raw.link, MAX_CELL_LINK);
  if (!body && !link) return null;
  const cellTone = tone(raw.tone);
  const sub = text(raw.sub, MAX_TABLE_CELL);
  return {
    ...(body ? { text: body } : {}),
    ...(sub ? { sub } : {}),
    ...(cellTone ? { tone: cellTone } : {}),
    ...(link ? { link } : {}),
  };
}

function tableOf(input: unknown): PluginPanelTable | null {
  const raw = record(input);
  const columns = list(raw.columns)
    .slice(0, MAX_TABLE_COLUMNS)
    .map((entry) => {
      const column = record(entry);
      const key = text(column.key, 40);
      const label = text(column.label, 40);
      if (!key || !label) return null;
      const normalized: PluginPanelTableColumn = {
        key,
        label,
        ...(column.grow === true ? { grow: true } : {}),
        ...(column.actions === true ? { actions: true } : {}),
      };
      return normalized;
    })
    .filter((entry): entry is PluginPanelTableColumn => entry !== null);
  const uniqueColumns = uniqueBy(columns, (column) => column.key);
  if (uniqueColumns.length === 0) return null;
  const rows = list(raw.rows)
    .slice(0, MAX_TABLE_ROWS)
    .map((entry) => {
      const row = record(entry);
      const key = text(row.key, 200);
      if (!key) return null;
      const rawCells = record(row.cells);
      const cells: Record<string, PluginPanelTableCell> = {};
      for (const column of uniqueColumns) {
        const cell = tableCellOf(rawCells[column.key]);
        if (cell) cells[column.key] = cell;
      }
      const actions = list(row.actions)
        .slice(0, MAX_ROW_ACTIONS)
        .map((entryAction) => actionOf(entryAction))
        .filter((entryAction): entryAction is PluginPanelAction => entryAction !== null)
        .map(({ hint: _hint, ...action }) => action);
      const uniqueActions = uniqueBy(actions, (action) => action.id);
      if (Object.keys(cells).length === 0 && uniqueActions.length === 0) return null;
      const normalized: PluginPanelTableRow = {
        key,
        cells,
        ...(uniqueActions.length > 0 ? { actions: uniqueActions } : {}),
      };
      return normalized;
    })
    .filter((entry): entry is PluginPanelTableRow => entry !== null);
  // 只有列没有行不画表：空表头比一句「还没有」占地方，插件该用 `empty` 说话。
  const uniqueRows = uniqueBy(rows, (row) => row.key);
  if (uniqueRows.length === 0) return null;
  return { columns: uniqueColumns, rows: uniqueRows };
}

function sectionOf(input: unknown): PluginPanelSection | null {
  const raw = record(input);
  const title = text(raw.title, 60);
  const rows = list(raw.rows)
    .slice(0, MAX_ROWS)
    .map((entry) => {
      const row = record(entry);
      const label = text(row.label, 60);
      if (!label) return null;
      const value = text(row.value, 240);
      const rowTone = tone(row.tone);
      const link = text(row.link, MAX_CELL_LINK);
      const normalized: PluginPanelRow = {
        label,
        ...(value ? { value } : {}),
        ...(rowTone ? { tone: rowTone } : {}),
        ...(row.wrap === true ? { wrap: true } : {}),
        ...(link ? { link } : {}),
      };
      return normalized;
    })
    .filter((entry): entry is PluginPanelRow => entry !== null);
  const items = list(raw.items)
    .slice(0, MAX_ITEMS)
    .map((entry) => itemOf(entry))
    .filter((entry): entry is PluginPanelItem => entry !== null);
  const uniqueItems = uniqueBy(items, (item) => item.key);
  const table = tableOf(raw.table);
  const fields = list(raw.fields)
    .slice(0, MAX_FIELDS)
    .map((entry) => fieldOf(entry))
    .filter((entry): entry is PluginPanelField => entry !== null);
  const uniqueFields = uniqueBy(fields, (field) => field.key);
  const actions = list(raw.actions)
    .slice(0, MAX_ACTIONS)
    .map((entry) => actionOf(entry))
    .filter((entry): entry is PluginPanelAction => entry !== null);
  const uniqueActions = uniqueBy(actions, (action) => action.id);
  const subtitle = text(raw.subtitle, 200);
  const empty = text(raw.empty, 200);
  const body = text(raw.text, MAX_SECTION_TEXT);
  const markdown = text(raw.markdown, MAX_SECTION_MARKDOWN);
  const editor = editorOf(raw.editor);
  // 只有真有输入框时，自动提交才有意义
  const commit = uniqueFields.length > 0 ? text(raw.commit, 60) : '';
  if (
    !title &&
    !body &&
    !markdown &&
    !editor &&
    rows.length === 0 &&
    uniqueItems.length === 0 &&
    !table &&
    uniqueFields.length === 0 &&
    uniqueActions.length === 0
  )
    return null;
  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    // 两者都是「一块正文」，同时给时按 markdown 画：一个分区的正文只有一处。
    ...(markdown ? { markdown } : body ? { text: body } : {}),
    ...(editor ? { editor } : {}),
    ...(title && raw.collapsed === true ? { collapsed: true } : {}),
    ...(rows.length > 0 ? { rows } : {}),
    ...(uniqueItems.length > 0 ? { items: uniqueItems } : {}),
    ...(table ? { table } : {}),
    ...(empty ? { empty } : {}),
    ...(uniqueFields.length > 0 ? { fields: uniqueFields } : {}),
    ...(commit ? { commit } : {}),
    ...(uniqueActions.length > 0 ? { actions: uniqueActions } : {}),
  };
}

/**
 * 就地编辑器：缺动作就是「改完没处交」，当没声明。
 *
 * 正文**可以是空串**：新建一个还没写内容的文件时，编辑器就是一张白纸，空正文不是
 * 「没声明」。以前这里把空值当没声明，于是「给新文件写第一条」的入口永远画不出来。
 *
 * 不 trim，超限只读告知：这份文本会被原样写回文件。
 */
function editorOf(input: unknown): PluginPanelEditor | undefined {
  const raw = record(input);
  const action = text(raw.action, MAX_ACTION_ID);
  if (!action) return undefined;
  const value = typeof raw.value === 'string' ? raw.value : '';
  if (value.length > MAX_EDITOR_TEXT) {
    return { action, value: `正文超过 ${MAX_EDITOR_TEXT} 字符，无法在面板中编辑，请使用文件编辑器`, readOnly: true };
  }
  const editLabel = text(raw.editLabel, 24);
  const saveLabel = text(raw.saveLabel, 24);
  const placeholder = text(raw.placeholder, 120);
  return {
    action,
    value,
    ...(editLabel ? { editLabel } : {}),
    ...(saveLabel ? { saveLabel } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(raw.readOnly === true ? { readOnly: true } : {}),
  };
}

/**
 * 把插件给的视图裁剪成页面能安全渲染的形状。
 *
 * 插件是自己写的代码，返回畸形视图不该让整块面板（乃至页面）崩掉：认不出的字段丢掉、
 * 超长文本截断、条目与动作有上限。缺失的 `title` 退回插件名——面板总得有个标题。
 */
export function normalizePluginPanelView(input: unknown, fallbackTitle = '插件'): PluginPanelView {
  const raw = record(input);
  const title = text(raw.title, 60) || fallbackTitle;
  const subtitle = text(raw.subtitle, 200);
  const statusRaw = record(raw.status);
  const statusLabel = text(statusRaw.label, 40);
  const sections = list(raw.sections)
    .slice(0, MAX_SECTIONS)
    .map((entry) => sectionOf(entry))
    .filter((entry): entry is PluginPanelSection => entry !== null);
  const menus = menusOf(raw.menus);
  const shortcutStates = shortcutStatesOf(raw.shortcutStates);
  const shortcuts = viewShortcutsOf(raw.shortcuts);
  const plan = planOf(raw.plan);
  const submenu = submenuOf(raw.submenu);
  const tag = tagOf(raw.tag);
  const cards = cardsOf(raw.cards);
  const statusBarRaw = record(raw.statusBar);
  const statusBarLabel = text(statusBarRaw.label, 40);
  const statusBarDetail = text(statusBarRaw.detail, 120);
  const statusBarTone = tone(statusBarRaw.tone);
  const statusBarSection = text(statusBarRaw.section, 60);
  return {
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(statusLabel
      ? { status: { label: statusLabel, ...(tone(statusRaw.tone) ? { tone: tone(statusRaw.tone) } : {}) } }
      : {}),
    ...(statusBarLabel
      ? {
          statusBar: {
            label: statusBarLabel,
            ...(statusBarTone ? { tone: statusBarTone } : {}),
            ...(statusBarDetail ? { detail: statusBarDetail } : {}),
            ...(statusBarSection ? { section: statusBarSection } : {}),
          },
        }
      : {}),
    ...(sections.length > 0 ? { sections } : {}),
    ...(menus ? { menus } : {}),
    ...(shortcutStates ? { shortcutStates } : {}),
    ...(shortcuts ? { shortcuts } : {}),
    ...(plan ? { plan } : {}),
    ...(submenu ? { submenu } : {}),
    ...(tag ? { tag } : {}),
    ...(cards ? { cards } : {}),
  };
}

/** 标识与版本不能截断后继续执行，否则两个不同目标会悄悄变成同一个。 */
function cardToken(value: unknown, max = MAX_ACTION_ID): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : '';
}

function cardsOf(value: unknown): PluginPanelCard[] | undefined {
  const cards: PluginPanelCard[] = [];
  const ids = new Set<string>();
  for (const entry of list(value).slice(0, MAX_CARDS)) {
    const raw = record(entry);
    const id = cardToken(raw.id);
    const revision = cardToken(raw.revision, 200);
    const title = text(raw.title, 80);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    if (!revision || !title) continue;
    const actions: PluginPanelCardAction[] = [];
    const actionIds = new Set<string>();
    for (const input of list(raw.actions).slice(0, MAX_CARD_ACTIONS)) {
      const action = record(input);
      const actionId = cardToken(action.id);
      const label = text(action.label, 32);
      if (!actionId || actionIds.has(actionId)) continue;
      actionIds.add(actionId);
      const key = cardToken(action.key, 200);
      // 有意提供的无效 key 不能退化成一次无目标动作。
      if (!label || (action.key !== undefined && !key)) continue;
      const actionTone = buttonTone(action.tone);
      actions.push({ id: actionId, label, ...(key ? { key } : {}), ...(actionTone ? { tone: actionTone } : {}) });
    }
    const summary = text(raw.summary, 240);
    const detail = text(raw.detail, 600);
    const cardTone = tone(raw.tone);
    const impressionAction = cardToken(raw.impressionAction);
    cards.push({
      id, title, revision,
      ...(summary ? { summary } : {}),
      ...(detail ? { detail } : {}),
      ...(cardTone ? { tone: cardTone } : {}),
      ...(actions.length ? { actions } : {}),
      ...(impressionAction ? { impressionAction } : {}),
    });
  }
  return cards.length ? cards : undefined;
}

function planOf(input: unknown): PluginPanelPlan | null {
  const raw = record(input);
  const title = text(raw.title, 60);
  if (!title) return null;
  const items = list(raw.items)
    .slice(0, MAX_PLAN_ITEMS)
    .map((entry, index): PluginPanelPlanItem | null => {
      const item = record(entry);
      const label = text(item.label, 160);
      if (!label) return null;
      const detail = text(item.detail, 240);
      const action = raw.showProgress === false ? text(item.action, 64) : '';
      const status = PLAN_ITEM_STATUSES.includes(item.status as PluginPanelPlanItemStatus)
        ? (item.status as PluginPanelPlanItemStatus)
        : 'pending';
      return {
        key: text(item.key, 200) || `${index}:${label}`,
        label,
        ...(action ? { action } : {}),
        ...(detail ? { detail } : {}),
        status,
      };
    })
    .filter((item): item is PluginPanelPlanItem => item !== null);
  // `items` 可以是空的：计划侧栏也能只放表单/信息卡片（例如「新建 Thread」的输入表单，
  // 没有验收清单这一节，`PlanDetails` 会跳过清单块）。
  const uniqueItems = uniqueBy(items, (item) => item.key ?? item.label);
  const actions = uniqueBy(
    list(raw.actions)
      .slice(0, MAX_ACTIONS)
      .map((entry) => actionOf(entry))
      .filter((entry): entry is PluginPanelAction => entry !== null),
    (action) => action.id,
  );
  const status = text(raw.status, 40);
  const planTone = tone(raw.tone);
  const itemsTitle = text(raw.itemsTitle, 24);
  return {
    title,
    ...(status ? { status } : {}),
    ...(planTone ? { tone: planTone } : {}),
    ...(raw.defaultOpen === false ? { defaultOpen: false } : {}),
    ...(itemsTitle ? { itemsTitle } : {}),
    ...(raw.showProgress === false ? { showProgress: false } : {}),
    items: uniqueItems,
    ...(actions.length > 0 ? { actions } : {}),
  };
}

function tagOf(input: unknown): PluginPanelComposerTag | null {
  const raw = record(input);
  const label = text(raw.label, 40);
  if (!label) return null;
  const tagIcon = isPluginPanelIcon(raw.icon) ? raw.icon : undefined;
  const title = text(raw.title, 120);
  const clearRaw = record(raw.clear);
  const clearAction = text(clearRaw.action, 64);
  const clearKey = text(clearRaw.key, 200);
  const clearLabel = text(clearRaw.label, 120);
  const clear = clearAction
    ? {
        action: clearAction,
        ...(clearKey ? { key: clearKey } : {}),
        ...(clearLabel ? { label: clearLabel } : {})
      }
    : undefined;
  return {
    label,
    ...(tagIcon ? { icon: tagIcon } : {}),
    ...(title ? { title } : {}),
    ...(clear ? { clear } : {})
  };
}

function submenuOf(input: unknown): PluginPanelSubmenu | null {
  const raw = record(input);
  const note = text(raw.note, 100);
  const items = list(raw.items)
    .slice(0, MAX_SUBMENU_ITEMS)
    .map((entry): PluginPanelSubmenuItem | null => {
      const item = record(entry);
      const action = text(item.action, 64);
      const label = text(item.label, 60);
      if (!action || !label) return null;
      const key = text(item.key, 200);
      const hint = text(item.hint, 60);
      const itemTone = buttonTone(item.tone);
      return {
        action,
        ...(key ? { key } : {}),
        label,
        ...(hint ? { hint } : {}),
        ...(item.selected === true ? { selected: true } : {}),
        ...(item.disabled === true ? { disabled: true } : {}),
        ...(itemTone ? { tone: itemTone } : {}),
      };
    })
    .filter((entry): entry is PluginPanelSubmenuItem => entry !== null);
  if (!items.length && !note) return null;
  return { ...(items.length ? { items } : {}), ...(note ? { note } : {}) };
}

/**
 * 视图里的快捷按钮：缺 `id` / `label`、或者点了什么也不会发生的，一律丢掉。
 *
 * 与列表类的归一化同一条规则：界面上不留点不动的按钮。`id` 必须符合快捷按钮的 id 约定，
 * 因为它同时是页面上的 key 与 `shortcutStates` 的键。
 */
function viewShortcutsOf(value: unknown): PluginPanelViewShortcut[] | undefined {
  const shortcuts: PluginPanelViewShortcut[] = [];
  const ids = new Set<string>();
  for (const entry of list(value).slice(0, MAX_VIEW_SHORTCUTS)) {
    const raw = record(entry);
    const id = text(raw.id, MAX_ACTION_ID);
    if (!id || !isValidPluginPanelShortcutId(id) || ids.has(id)) continue;
    // id 先占住再判其它字段：页面上 id 同时是 React key 与 `shortcutStates` 的键，
    // 两条同 id 的按钮会让状态串到另一颗上去。前一条不可用也照样占位。
    ids.add(id);
    const label = text(raw.label, MAX_VIEW_SHORTCUT_LABEL);
    if (!label) continue;
    const action = text(raw.action, MAX_ACTION_ID);
    const section = text(raw.section, 60);
    // 菜单名超出上限时截断会指向一块不存在的菜单：宁可当没写，也不做一次认不出的跳转。
    const rawMenu = typeof raw.menu === 'string' ? raw.menu.trim() : '';
    const menu = rawMenu.length > 0 && rawMenu.length <= 40 ? rawMenu : '';
    // `action` 与 `section` 同时给时按 `action` 画（与清单里的那条规则一致：点击做什么
    // 只有一件事）；`menu` 只是悬停/点击展开的那一层，三者都没有就没有落点。
    if (!action && !section && !menu) continue;
    const key = text(raw.key, MAX_ACTION_ID);
    const style = shortcutStyleOf(raw.style);
    const preview = shortcutPreviewOf(raw.preview);
    shortcuts.push({
      id,
      label,
      ...(action ? { action } : {}),
      ...(!action && section ? { section } : {}),
      ...(menu ? { menu } : {}),
      ...(key ? { key } : {}),
      ...(style ? { style } : {}),
      ...(preview ? { preview } : {}),
    });
  }
  return shortcuts.length > 0 ? shortcuts : undefined;
}

/** 预览必须同时有标题和至少一块可读内容；畸形预览不影响按钮本身。 */
function shortcutPreviewOf(value: unknown): PluginPanelShortcutPreview | undefined {
  const raw = record(value);
  const title = text(raw.title, 80);
  if (!title) return undefined;
  const subtitle = text(raw.subtitle, 120);
  const body = text(raw.text, MAX_DIALOG_TEXT);
  const markdown = verbatim(raw.markdown, MAX_SHORTCUT_PREVIEW_MARKDOWN).trim();
  const columns = list(raw.columns).slice(0, MAX_DIALOG_COLUMNS).map((column) => text(column, 30)).filter(Boolean);
  const actions = dialogActionsOf(raw.actions);
  const rows = list(raw.rows)
    .slice(0, MAX_DIALOG_ROWS)
    .map((row) => {
      const cells = list(row).slice(0, columns.length).map((cell) => dialogCellOf(cell));
      if (!cells.some((cell) => cell !== null)) return null;
      return columns.map((_, index) => cells[index] ?? { text: '' });
    })
    .filter((row): row is PluginPanelDialogCell[] => row !== null);
  // 纯链接预览的完整地址供二次悬停查看，与表格链接使用相同长度上限。
  const linkNote = typeof raw.note === 'string' && /^https?:\/\/\S+$/i.test(raw.note.trim());
  const note = text(raw.note, linkNote ? MAX_CELL_LINK : 400);
  if (!body && !markdown && rows.length === 0 && !note && !actions) return undefined;
  return {
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(markdown ? { markdown } : body ? { text: body } : {}),
    ...(columns.length && rows.length ? { columns, rows } : {}),
    ...(note ? { note } : {}),
    ...(actions ? { actions } : {}),
  };
}

function shortcutStatesOf(value: unknown): Record<string, PluginPanelShortcutState> | undefined {
  const states: Record<string, PluginPanelShortcutState> = {};
  let count = 0;
  for (const [id, input] of Object.entries(record(value))) {
    if (!isValidPluginPanelShortcutId(id) || !input || typeof input !== 'object' || Array.isArray(input)) continue;
    const raw = record(input);
    const badge = text(raw.badge, MAX_SHORTCUT_BADGE);
    const disabledReason = text(raw.disabledReason, MAX_SHORTCUT_DISABLED_REASON);
    const state: PluginPanelShortcutState = {
      ...(badge ? { badge } : {}),
      ...(typeof raw.disabled === 'boolean' ? { disabled: raw.disabled } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    };
    if (Object.keys(state).length === 0) continue;
    Object.defineProperty(states, id, { value: state, enumerable: true, configurable: true, writable: true });
    if (++count >= MAX_SHORTCUT_STATES) break;
  }
  return count ? states : undefined;
}

/**
 * 快捷按钮的悬浮菜单：`{ [menuKey]: 条目[] }`。
 *
 * 没有 `action` 的条目点了什么也不会发生，直接丢掉（与清单里的快捷按钮同一条规则：
 * 界面上不留点不动的项）；整块为空就当插件没给，页面回落到「按钮暂无可用条目」。
 */
function menusOf(value: unknown): Record<string, PluginPanelMenu> | undefined {
  const menus: Record<string, PluginPanelMenu> = {};
  for (const [rawKey, rawMenu] of Object.entries(record(value))) {
    const key = text(rawKey, 40);
    if (!key) continue;
    const menu = menuOf(rawMenu);
    if (!menu) continue;
    Object.defineProperty(menus, key, {
      value: menu,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (Object.keys(menus).length >= MAX_MENUS) break;
  }
  return Object.keys(menus).length > 0 ? menus : undefined;
}

/**
 * 菜单表格：列与单元格和面板里的表同一份归一化，只是每行多一个必填的 `action`。
 *
 * 缺动作的行丢——悬停出来一行点不动的事实，比不显示更让人以为界面坏了。
 */
function menuOf(input: unknown): PluginPanelMenu | null {
  const raw = record(input);
  const columns = list(raw.columns)
    .slice(0, MAX_MENU_COLUMNS)
    .map((entry) => {
      const column = record(entry);
      const key = text(column.key, 40);
      const label = text(column.label, 40);
      if (!key || !label) return null;
      const normalized: PluginPanelTableColumn = {
        key,
        label,
        ...(column.grow === true ? { grow: true } : {}),
      };
      return normalized;
    })
    .filter((entry): entry is PluginPanelTableColumn => entry !== null);
  const note = text(raw.note, 400);
  const uniqueColumns = uniqueBy(columns, (column) => column.key);
  // 只有一句话、没有表的菜单是合法的：一条可点的记录都没有时，「为什么没有」就是全部内容。
  if (uniqueColumns.length === 0) return note ? { columns: [], rows: [], note } : null;
  const rows = list(raw.rows)
    .slice(0, MAX_MENU_ITEMS)
    .map((entry) => {
      const row = record(entry);
      const action = text(row.action, MAX_ACTION_ID);
      if (!action) return null;
      const rawCells = record(row.cells);
      const cells: Record<string, PluginPanelTableCell> = {};
      for (const column of uniqueColumns) {
        const cell = tableCellOf(rawCells[column.key]);
        if (cell) cells[column.key] = cell;
      }
      if (Object.keys(cells).length === 0) return null;
      const key = text(row.key, MAX_MENU_KEY) || text(cells[uniqueColumns[0].key]?.text, MAX_MENU_KEY);
      if (!key) return null;
      return { key, action, cells } satisfies PluginPanelMenuRow;
    })
    .filter((entry): entry is PluginPanelMenuRow => entry !== null);
  const uniqueRows = uniqueBy(rows, (row) => row.key);
  if (uniqueRows.length === 0) return note ? { columns: [], rows: [], note } : null;
  return { columns: uniqueColumns, rows: uniqueRows, ...(note ? { note } : {}) };
}

/** 动作入参的归一化：插件拿到的一定是干净的 `{ action, key?, values? }`。 */
export function normalizePluginPanelAction(input: unknown): PluginPanelActionInput | null {
  const raw = record(input);
  const action = text(raw.action, 64);
  if (!action) return null;
  const key = text(raw.key, 200);
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(record(raw.values))) {
    if (typeof value === 'string') values[name] = text(value, 2000);
  }
  // 整篇正文（就地编辑器）：原样回传，不 trim——首行缩进、结尾换行都是文件的一部分。
  if (typeof raw.text === 'string' && raw.text.length > MAX_EDITOR_TEXT) {
    throw new RangeError(`正文超过 ${MAX_EDITOR_TEXT} 字符，未保存；请缩短正文或使用文件编辑器`);
  }
  return {
    action,
    ...(key ? { key } : {}),
    ...(Object.keys(values).length > 0 ? { values } : {}),
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
  };
}

/**
 * 动作回包的归一化：一句非空文本 + 两种可选效果，其余一律当作「没说话」。
 *
 * 提示词的长度上限比普通文案大得多（它是给模型看的一整段），但仍然有上限：插件不该用
 * 这条通道搬运整个文件，那是 `compose` 之外的事。
 */
export function normalizePluginPanelActionResult(input: unknown): PluginPanelActionResult {
  const raw = record(input);
  const message = text(raw.message, 120);
  const compose = text(raw.compose, MAX_PROMPT);
  const newSession = normalizePluginNewSession(raw.newSession);
  const dialog = dialogOf(raw.dialog);
  const openPath = openPathOf(raw.openPath);
  const openExternal = openExternalOf(raw.openExternal);
  const openReview = openReviewOf(raw.openReview);
  const openPage = openPageOf(raw.openPage);
  return {
    ...(message ? { message } : {}),
    ...(compose ? { compose } : {}),
    ...(compose && raw.composePrefix === true ? { composePrefix: true } : {}),
    ...(raw.keepDrafts === true ? { keepDrafts: true } : {}),
    ...(raw.openPanel === false ? { openPanel: false } : {}),
    ...(newSession ? { newSession } : {}),
    ...(dialog ? { dialog } : {}),
    ...(openPath ? { openPath } : {}),
    ...(openExternal ? { openExternal } : {}),
    ...(openReview ? { openReview } : {}),
    ...(openPage ? { openPage } : {}),
  };
}

/**
 * 只放行真能交给系统浏览器的地址：`javascript:` / `file:` 这类到了宿主手里就是一次导航，
 * 且用户完全看不出发生了什么。
 */
function openExternalOf(value: unknown): string | undefined {
  const url = text(value, MAX_CELL_LINK);
  return /^(https?:|mailto:)/i.test(url) ? url : undefined;
}

/**
 * 「打开我自己的整页」：`{}` 也是合法写法（就是「开我这个插件的页面」）。
 *
 * 不能因为对象空就丢掉——那正是最常见的一种写法。只有明确给了 pluginId 或 search 时才
 * 需要长度归一化；认不出的形状（字符串、数组）当没写，宿主不会拿它去开一个空页面。
 */
function openPageOf(value: unknown): PluginPanelOpenPage | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    const pluginId = text(raw.pluginId, 120);
    const search: Record<string, string> = {};
    for (const [key, item] of Object.entries(record(raw.search))) {
      const name = key.trim().slice(0, 64);
      const content = text(item, 512);
      if (name && content) search[name] = content;
    }
    return {
      ...(pluginId ? { pluginId } : {}),
      ...(Object.keys(search).length > 0 ? { search } : {}),
    };
  }
  // `openPage: true` 与 `{}` 同义：插件在一份 JSON 里写「打开我的页面」。
  return value === true ? {} : undefined;
}

function openReviewOf(value: unknown): PluginPanelOpenReview | undefined {
  const raw = record(value);
  const cwd = text(raw.cwd, MAX_PATH);
  if (!cwd) return undefined;
  // 不替插件补一个默认基线：仓库的默认分支可能是 `main`，编成 `master` 会让宿主落进
  // 「无法解析基线」并退化成空 diff。缺省交给 Git 侧按远端默认分支解析。
  const base = text(raw.base, 120);
  const head = text(raw.head, 120);
  const label = text(raw.label, 80);
  return {
    cwd,
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    ...(label ? { label } : {}),
  };
}

function openPathOf(value: unknown): PluginPanelOpenPath | undefined {
  if (typeof value === 'string') {
    const path = text(value, MAX_PATH);
    return path ? { path } : undefined;
  }
  const raw = record(value);
  const path = text(raw.path, MAX_PATH);
  if (!path) return undefined;
  const line = Number(raw.line);
  return {
    path,
    ...(Number.isFinite(line) && line > 0 ? { line: Math.floor(line) } : {}),
    ...(raw.focus === true ? { focus: true } : {}),
  };
}

function dialogCellOf(value: unknown): PluginPanelDialogCell | null {
  // 纯字符串是常见写法（表头下的普通列），别强迫插件给每一格都包一层对象
  if (typeof value === 'string') {
    const cellText = text(value, MAX_TEXT);
    return cellText ? { text: cellText } : null;
  }
  const raw = record(value);
  const cellText = text(raw.text, MAX_TEXT);
  if (!cellText) return null;
  const link = text(raw.link, MAX_CELL_LINK);
  return {
    text: cellText,
    ...(link ? { link } : {}),
    ...(tone(raw.tone) ? { tone: tone(raw.tone) } : {}),
  };
}

/**
 * 弹窗的归一化：没有标题就什么都不画。
 *
 * 正文与表格都是可选的，但至少要有一样，否则这个弹窗只剩标题（那时它的意义就是一句
 * message）。每行裁到列数、空行丢掉；单格认不出就当空格——表结构本身不该因为一格畸形而消失。
 */
function dialogOf(value: unknown): PluginPanelDialog | undefined {
  const raw = record(value);
  const title = text(raw.title, 60);
  if (!title) return undefined;
  const columns = list(raw.columns)
    .slice(0, MAX_DIALOG_COLUMNS)
    .map((column) => text(column, 30))
    .filter(Boolean);
  const body = text(raw.text, MAX_DIALOG_TEXT);
  // Markdown 正文比纯文本宽一档（和面板分区里的 `markdown` 同一个上限）：
  // 它装的是整篇说明，不是「一句话」。
  const markdown = verbatim(raw.markdown, MAX_SECTION_MARKDOWN).trim();
  const qr = dialogQrOf(raw.qr);
  const actions = dialogActionsOf(raw.actions);
  if (columns.length === 0 && !body && !markdown && !qr && !actions) return undefined;
  const rows = list(raw.rows)
    .slice(0, MAX_DIALOG_ROWS)
    .map((row) => {
      const cells = list(row)
        .slice(0, columns.length)
        .map((cell) => dialogCellOf(cell));
      if (!cells.some((cell) => cell !== null)) return null;
      // 补齐到列数：宿主按列画格子，短行不该让后面的列错位
      return columns.map((_, index) => cells[index] ?? { text: '' });
    })
    .filter((row): row is PluginPanelDialogCell[] => row !== null);
  const subtitle = text(raw.subtitle, 200);
  const note = text(raw.note, 400);
  const configure = dialogLabelButtonOf(raw.configure);
  const panel = dialogLabelButtonOf(raw.panel);
  return {
    title,
    columns,
    rows,
    ...(body ? { text: body } : {}),
    ...(markdown ? { markdown } : {}),
    ...(qr ? { qr } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(note ? { note } : {}),
    ...(configure ? { configure } : {}),
    ...(panel ? { panel } : {}),
    ...(actions ? { actions } : {}),
  };
}

/**
 * 弹窗底部的动作按钮：缺 `id` / `label` 的丢掉，最多 3 颗。
 *
 * 三颗是弹窗底部的上限：再多的选择已经不适合放在一个「说明」里，那应该是一块面板或
 * 一排快捷按钮。`id` 必须是合法的动作 id——它就是点下去交给插件的那一个 id。
 */
function dialogActionsOf(value: unknown): PluginPanelDialogAction[] | undefined {
  const actions: PluginPanelDialogAction[] = [];
  for (const entry of list(value)) {
    const raw = record(entry);
    const id = text(raw.id, MAX_ACTION_ID);
    const label = text(raw.label, 24);
    if (!id || !label) continue;
    const key = text(raw.key, MAX_ACTION_ID);
    const icon = text(raw.icon, 40);
    const actionTone = buttonTone(raw.tone);
    actions.push({
      id,
      label,
      ...(key ? { key } : {}),
      ...(icon ? { icon } : {}),
      ...(actionTone ? { tone: actionTone } : {}),
      ...(raw.disabled === true ? { disabled: true } : {}),
    });
    if (actions.length >= MAX_DIALOG_ACTIONS) break;
  }
  return actions.length > 0 ? actions : undefined;
}

/** 二维码：`value` 是唯一的硬条件，没内容就没有码可画。 */
function dialogQrOf(value: unknown): PluginPanelDialogQr | undefined {
  // 只有一段地址时直接写字符串也行：`qr: link` 比 `qr: { value: link }` 少一层括号。
  if (typeof value === 'string') {
    const content = text(value, MAX_CELL_LINK);
    return content ? { value: content } : undefined;
  }
  const raw = record(value);
  const content = text(raw.value, MAX_CELL_LINK);
  if (!content) return undefined;
  const caption = text(raw.caption, MAX_TEXT);
  return { value: content, ...(caption ? { caption } : {}) };
}

/** 「去配置」/「打开面板」这类只带文案的按钮：`true` 与 `{}` 一样，只是没写自定义文案。 */
function dialogLabelButtonOf(value: unknown): { label?: string } | undefined {
  if (value === undefined || value === false) return undefined;
  const raw = record(value);
  const label = text(raw.label, 32);
  return label ? { label } : {};
}
