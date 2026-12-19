import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  Archive,
  Blocks,
  Bot,
  Brain,
  Cable,
  CalendarDays,
  ClipboardList,
  Clock,
  Cloud,
  Compass,
  Copy,
  Cpu,
  createLucideIcon,
  Database,
  Eraser,
  FileText,
  FileSearch,
  GitBranch,
  GitCommit,
  Globe,
  HeartPulse,
  KeyRound,
  Layers,
  Lightbulb,
  ListChecks,
  MessageSquare,
  Mic,
  MonitorSmartphone,
  MousePointerClick,
  NotebookPen,
  Package,
  PanelsTopLeft,
  Puzzle,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Tags,
  Terminal,
  TextCursorInput,
  UsersRound,
  Video,
  Wrench,
  Zap,
} from 'lucide-react';
import { PLUGIN_ICON_ASSETS, PLUGIN_ICON_TILE_DEFAULT } from './pluginIconAssets.js';

export { PLUGIN_ICON_ASSETS, PLUGIN_ICON_TILE_DEFAULT };

/**
 * 线性图标表（lucide）：`plugin.json` 的 `icon` 或动作 / 菜单行写这里的键（kebab-case），
 * 界面据此取图标组件。插件目录的小云整彩图标在 `pluginIconAssets.ts`（`mascot-*`），
 * 与这张表共用同一个 `icon` 名字空间，由 `resolvePluginIcon` 先查资源表、再查这张表。
 *
 * 清单里存的是名字而不是组件：插件是数据 + 入口，配置页和桌面端各自打包图标库，只有名字是
 * 两端都能读的约定。表是封闭的——不认识的名称回退到 `DEFAULT_PLUGIN_ICON`，而不是让页面
 * 去猜一个图标库里的任意符号。新增线性图标 = 在这里登记一行；新增整彩 SVG = 放进
 * `icon-assets/` 并登记彩稿和小尺寸线稿。
 */
export const PLUGIN_ICONS = {
  archive: Archive,
  blocks: Blocks,
  bot: Bot,
  brain: Brain,
  cable: Cable,
  calendar: CalendarDays,
  'clipboard-list': ClipboardList,
  clock: Clock,
  cloud: Cloud,
  compass: Compass,
  cpu: Cpu,
  database: Database,
  eraser: Eraser,
  'file-text': FileText,
  'git-branch': GitBranch,
  'git-commit': GitCommit,
  globe: Globe,
  'heart-pulse': HeartPulse,
  layers: Layers,
  lightbulb: Lightbulb,
  'list-checks': ListChecks,
  'message-square': MessageSquare,
  mic: Mic,
  'monitor-smartphone': MonitorSmartphone,
  'mouse-pointer-click': MousePointerClick,
  'notebook-pen': NotebookPen,
  package: Package,
  puzzle: Puzzle,
  search: Search,
  server: Server,
  'settings-2': Settings2,
  'shield-check': ShieldCheck,
  smartphone: Smartphone,
  sparkles: Sparkles,
  tags: Tags,
  terminal: Terminal,
  'text-cursor-input': TextCursorInput,
  video: Video,
  wrench: Wrench,
  zap: Zap,
} satisfies Record<string, LucideIcon>;

// 14px 工具栏沿用 24 格、2 单位描边。用小云的两只眼睛代替日历点阵和切换箭头中间的头像。
const calendarMark = createLucideIcon('CalendarMark', [
  ['rect', { x: '3', y: '5', width: '18', height: '16', rx: '3', key: 'page' }],
  ['path', { d: 'M7 3v4m10-4v4M3 10h18M9.5 14v3m5-3v3', key: 'rings-and-eyes' }],
]);
const roleMark = createLucideIcon('RoleMark', [
  ['path', { d: 'M4 10a8.25 8.25 0 0 1 14-4l2 2m0-5v5h-5M20 14a8.25 8.25 0 0 1-14 4l-2-2m0 5v-5h5', key: 'swap' }],
  ['path', { d: 'M10 11v2m4-2v2', key: 'eyes' }],
]);

const compactIcons: Record<string, LucideIcon> = {
  'mascot-ask': MessageSquare,
  'mascot-browser-control': PanelsTopLeft,
  'mascot-commit': GitCommit,
  'mascot-computer-use': MousePointerClick,
  'mascot-floatingwindow': Copy,
  'mascot-global-search': Search,
  'mascot-mica-maccy': ClipboardList,
  'mascot-mica-server': Server,
  'mascot-quick-buttons': Zap,
  'mascot-reply-digest': FileText,
  'mascot-role-switch': roleMark,
  'mascot-schedule': calendarMark,
  'mascot-session-compact': Archive,
  'mascot-session-inspect': FileSearch,
  'mascot-session-rename': TextCursorInput,
  'mascot-session-tags': Tags,
  'mascot-ssh': KeyRound,
  'mascot-subagent': UsersRound,
  'mascot-terminal-control': Terminal,
  'mascot-thread': Layers,
  'mascot-todo': ListChecks,
  'mascot-voice-input': Mic,
  'mascot-web-search': Globe,
};

export type LucidePluginIconName = keyof typeof PLUGIN_ICONS;

/** 图标名：lucide 名字（单色线性，给按钮 / 动作行用）或 `mascot-*` 整彩 SVG 资源。 */
export type PluginIconName = LucidePluginIconName | keyof typeof PLUGIN_ICON_ASSETS;

/** 清单没声明 `icon`（或写了不认识的名称）时用的图标。 */
export const DEFAULT_PLUGIN_ICON: LucidePluginIconName = 'blocks';

/** 两种图标在调用处都是同一种组件：`<Icon size={14} />`，或作为 `icon` 传给共享按钮。 */
export type PluginIconRenderProps = {
  size?: number;
  strokeWidth?: number;
  className?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
};

export type PluginIconComponent = (props: PluginIconRenderProps) => ReactNode;

/**
 * 整彩 SVG 资源以 `data:` 图片呈现，而不是把源码内联进 DOM：每枚图标自带渐变与裁切 id，
 * 各自成一份独立文档就不会和同页的其它实例串 id，也不用 `dangerouslySetInnerHTML`。
 * 只在创建对应组件时编码一次。目录和详情放大显示透明稿时，等比减细主轮廓与内部线条。
 */
function assetDataUri(name: string, variant: PluginIconVariant): string {
  const original = PLUGIN_ICON_ASSETS[name]!;
  const svg =
    variant === 'catalog' && !name.startsWith('mascot-tile-')
      ? original.replace(/stroke-width="(\d+(?:\.\d+)?)"/g, (_, width: string) =>
          `stroke-width="${(Number(width) * 0.8).toFixed(2)}"`,
        )
      : original;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const ASSET_COMPONENTS = new Map<string, PluginIconComponent>();

type PluginIconVariant = 'auto' | 'brand' | 'catalog';

function assetIconComponent(name: string, variant: PluginIconVariant): PluginIconComponent {
  const cacheKey = `${variant}:${name}`;
  const cached = ASSET_COMPONENTS.get(cacheKey);
  if (cached) return cached;
  const src = assetDataUri(name, variant);
  const Compact = compactIcons[name.replace(/^mascot-tile-/, 'mascot-')];
  const component: PluginIconComponent = ({ size = 16, className, strokeWidth = 2 }) => {
    if (variant === 'auto' && size <= 16 && Compact) {
      return <Compact size={size} strokeWidth={strokeWidth} className={className} aria-hidden="true" />;
    }
    return (
      <img
        src={src}
        width={size}
        height={size}
        className={className}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-plugin-icon="asset"
      />
    );
  };
  ASSET_COMPONENTS.set(cacheKey, component);
  return component;
}

export function resolvePluginIcon(
  name: string | undefined,
  variant: PluginIconVariant = 'auto',
): PluginIconComponent {
  let key = (name || '').trim();
  // 整彩图标有「无底色贴纸」与「带底板方块」两套外壳（`mascot-*` / `mascot-tile-*`）：
  // `PLUGIN_ICON_TILE_DEFAULT` 一键切默认形态，清单里单独写 `mascot-tile-<名字>` 可按插件指定。
  if (PLUGIN_ICON_TILE_DEFAULT && key.startsWith('mascot-') && !key.startsWith('mascot-tile-')) {
    const tiled = `mascot-tile-${key.slice('mascot-'.length)}`;
    if (Object.prototype.hasOwnProperty.call(PLUGIN_ICON_ASSETS, tiled)) key = tiled;
  }
  // `mascot-*` 资源图标优先；其余按 lucide 名字表取，表外名字回落默认方块图标。
  if (Object.prototype.hasOwnProperty.call(PLUGIN_ICON_ASSETS, key)) return assetIconComponent(key, variant);
  return Object.hasOwn(PLUGIN_ICONS, key)
    ? PLUGIN_ICONS[key as LucidePluginIconName]
    : PLUGIN_ICONS[DEFAULT_PLUGIN_ICON];
}

type PluginIconProps = {
  name?: string;
  /** brand 保留原彩稿，catalog 供插件卡片与详情使用，auto 在小尺寸下使用线稿。 */
  variant?: PluginIconVariant;
  size?: number;
  strokeWidth?: number;
  className?: string;
};

/** 插件图标：插件页的卡片、详情页与桌面端插件菜单共用这一份取法。 */
export function PluginIcon({ name, size = 16, strokeWidth, className, variant }: PluginIconProps) {
  const Icon = resolvePluginIcon(name, variant);
  const width = strokeWidth ?? (size <= 16 ? 2 : 1.8);
  return <Icon size={size} strokeWidth={width} className={className} aria-hidden="true" />;
}
