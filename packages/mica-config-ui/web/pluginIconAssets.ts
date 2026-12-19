/**
 * 每个图标保留两份可独立修改的彩稿。16px 及以下默认使用单色线稿，品牌入口保留彩稿。
 * - `mascot-<名字>.svg`：无底色贴纸（透明底 + 矢量深蓝描边 `#132B5E`，不用滤镜），当前默认；
 * - `mascot-tile-<名字>.svg`：方案 B 原稿的方块底板（渐变底 + 圆角裁切），保留备用（暗色主题备选）。
 *
 * 源文件在 `web/icon-assets/`，这里用 `?raw` 把 SVG 源码内联进产物——配置页（Vite 构建）与
 * 桌面端 renderer（electron-vite）走同一份导入，不需要运行期再发请求，单二进制里也不依赖插件目录。
 * 清单 `icon` 写 `mascot-<名字>` 就取这里的图标；`PLUGIN_ICON_TILE_DEFAULT` 一键切回带底板版，
 * 也可以按插件单写 `mascot-tile-<名字>`。
 *
 * 新增图标时在这里登记两份彩稿，并在 compactIcons 中指定小尺寸图标。
 */

import mascotAsk from './icon-assets/mascot-ask.svg?raw';
import mascotBrowserControl from './icon-assets/mascot-browser-control.svg?raw';
import mascotCommit from './icon-assets/mascot-commit.svg?raw';
import mascotComputerUse from './icon-assets/mascot-computer-use.svg?raw';
import mascotFloatingwindow from './icon-assets/mascot-floatingwindow.svg?raw';
import mascotGlobalSearch from './icon-assets/mascot-global-search.svg?raw';
import mascotMicaMaccy from './icon-assets/mascot-mica-maccy.svg?raw';
import mascotMicaServer from './icon-assets/mascot-mica-server.svg?raw';
import mascotQuickButtons from './icon-assets/mascot-quick-buttons.svg?raw';
import mascotReplyDigest from './icon-assets/mascot-reply-digest.svg?raw';
import mascotRoleSwitch from './icon-assets/mascot-role-switch.svg?raw';
import mascotSchedule from './icon-assets/mascot-schedule.svg?raw';
import mascotSessionCompact from './icon-assets/mascot-session-compact.svg?raw';
import mascotSessionInspect from './icon-assets/mascot-session-inspect.svg?raw';
import mascotSessionRename from './icon-assets/mascot-session-rename.svg?raw';
import mascotSessionTags from './icon-assets/mascot-session-tags.svg?raw';
import mascotSsh from './icon-assets/mascot-ssh.svg?raw';
import mascotSubagent from './icon-assets/mascot-subagent.svg?raw';
import mascotTerminalControl from './icon-assets/mascot-terminal-control.svg?raw';
import mascotThread from './icon-assets/mascot-thread.svg?raw';
import mascotTodo from './icon-assets/mascot-todo.svg?raw';
import mascotVoiceInput from './icon-assets/mascot-voice-input.svg?raw';
import mascotWebSearch from './icon-assets/mascot-web-search.svg?raw';
import mascotTileAsk from './icon-assets/mascot-tile-ask.svg?raw';
import mascotTileBrowserControl from './icon-assets/mascot-tile-browser-control.svg?raw';
import mascotTileCommit from './icon-assets/mascot-tile-commit.svg?raw';
import mascotTileComputerUse from './icon-assets/mascot-tile-computer-use.svg?raw';
import mascotTileFloatingwindow from './icon-assets/mascot-tile-floatingwindow.svg?raw';
import mascotTileGlobalSearch from './icon-assets/mascot-tile-global-search.svg?raw';
import mascotTileMicaMaccy from './icon-assets/mascot-tile-mica-maccy.svg?raw';
import mascotTileMicaServer from './icon-assets/mascot-tile-mica-server.svg?raw';
import mascotTileQuickButtons from './icon-assets/mascot-tile-quick-buttons.svg?raw';
import mascotTileReplyDigest from './icon-assets/mascot-tile-reply-digest.svg?raw';
import mascotTileRoleSwitch from './icon-assets/mascot-tile-role-switch.svg?raw';
import mascotTileSchedule from './icon-assets/mascot-tile-schedule.svg?raw';
import mascotTileSessionCompact from './icon-assets/mascot-tile-session-compact.svg?raw';
import mascotTileSessionInspect from './icon-assets/mascot-tile-session-inspect.svg?raw';
import mascotTileSessionRename from './icon-assets/mascot-tile-session-rename.svg?raw';
import mascotTileSessionTags from './icon-assets/mascot-tile-session-tags.svg?raw';
import mascotTileSsh from './icon-assets/mascot-tile-ssh.svg?raw';
import mascotTileSubagent from './icon-assets/mascot-tile-subagent.svg?raw';
import mascotTileTerminalControl from './icon-assets/mascot-tile-terminal-control.svg?raw';
import mascotTileThread from './icon-assets/mascot-tile-thread.svg?raw';
import mascotTileTodo from './icon-assets/mascot-tile-todo.svg?raw';
import mascotTileVoiceInput from './icon-assets/mascot-tile-voice-input.svg?raw';
import mascotTileWebSearch from './icon-assets/mascot-tile-web-search.svg?raw';

/** 插件图标默认用哪套外壳：false = 无底色贴纸（当前），true = 带底板方块（方案 B 原稿）。 */
export const PLUGIN_ICON_TILE_DEFAULT = false;

export const PLUGIN_ICON_ASSETS: Record<string, string> = {
  'mascot-ask': mascotAsk,
  'mascot-browser-control': mascotBrowserControl,
  'mascot-commit': mascotCommit,
  'mascot-computer-use': mascotComputerUse,
  'mascot-floatingwindow': mascotFloatingwindow,
  'mascot-global-search': mascotGlobalSearch,
  'mascot-mica-maccy': mascotMicaMaccy,
  'mascot-mica-server': mascotMicaServer,
  'mascot-quick-buttons': mascotQuickButtons,
  'mascot-reply-digest': mascotReplyDigest,
  'mascot-role-switch': mascotRoleSwitch,
  'mascot-schedule': mascotSchedule,
  'mascot-session-compact': mascotSessionCompact,
  'mascot-session-inspect': mascotSessionInspect,
  'mascot-session-rename': mascotSessionRename,
  'mascot-session-tags': mascotSessionTags,
  'mascot-ssh': mascotSsh,
  'mascot-subagent': mascotSubagent,
  'mascot-terminal-control': mascotTerminalControl,
  'mascot-thread': mascotThread,
  'mascot-todo': mascotTodo,
  'mascot-voice-input': mascotVoiceInput,
  'mascot-web-search': mascotWebSearch,
  'mascot-tile-ask': mascotTileAsk,
  'mascot-tile-browser-control': mascotTileBrowserControl,
  'mascot-tile-commit': mascotTileCommit,
  'mascot-tile-computer-use': mascotTileComputerUse,
  'mascot-tile-floatingwindow': mascotTileFloatingwindow,
  'mascot-tile-global-search': mascotTileGlobalSearch,
  'mascot-tile-mica-maccy': mascotTileMicaMaccy,
  'mascot-tile-mica-server': mascotTileMicaServer,
  'mascot-tile-quick-buttons': mascotTileQuickButtons,
  'mascot-tile-reply-digest': mascotTileReplyDigest,
  'mascot-tile-role-switch': mascotTileRoleSwitch,
  'mascot-tile-schedule': mascotTileSchedule,
  'mascot-tile-session-compact': mascotTileSessionCompact,
  'mascot-tile-session-inspect': mascotTileSessionInspect,
  'mascot-tile-session-rename': mascotTileSessionRename,
  'mascot-tile-session-tags': mascotTileSessionTags,
  'mascot-tile-ssh': mascotTileSsh,
  'mascot-tile-subagent': mascotTileSubagent,
  'mascot-tile-terminal-control': mascotTileTerminalControl,
  'mascot-tile-thread': mascotTileThread,
  'mascot-tile-todo': mascotTileTodo,
  'mascot-tile-voice-input': mascotTileVoiceInput,
  'mascot-tile-web-search': mascotTileWebSearch,
};
