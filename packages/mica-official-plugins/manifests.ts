import { parsePluginManifest, type PluginManifest } from '@packages/mica-plugin/PluginManifest.js';
import askManifest from '../../plugins/ask/plugin.json';
import browserControlManifest from '../../plugins/browser-control/plugin.json';
import commitManifest from '../../plugins/commit/plugin.json';
import computerUseManifest from '../../plugins/computer-use/plugin.json';
import connectionsManifest from '../../plugins/connections/plugin.json';
import floatingWindowManifest from '../../plugins/floatingwindow/plugin.json';
import globalSearchManifest from '../../plugins/global-search/plugin.json';
import goalManifest from '../../plugins/goal/plugin.json';
import maccyManifest from '../../plugins/mica-maccy/plugin.json';
import micaServerManifest from '../../plugins/mica-server/plugin.json';
import quickButtonsManifest from '../../plugins/quick-buttons/plugin.json';
import replyDigestManifest from '../../plugins/reply-digest/plugin.json';
import scheduleManifest from '../../plugins/schedule/plugin.json';
import scheduledTasksManifest from '../../plugins/scheduled-tasks/plugin.json';
import sessionCompactManifest from '../../plugins/session-compact/plugin.json';
import sessionInspectManifest from '../../plugins/session-inspect/plugin.json';
import sessionRenameManifest from '../../plugins/session-rename/plugin.json';
import sessionTagsManifest from '../../plugins/session-tags/plugin.json';
import sshManifest from '../../plugins/ssh/plugin.json';
import subagentManifest from '../../plugins/subagent/plugin.json';
import terminalControlManifest from '../../plugins/terminal-control/plugin.json';
import threadManifest from '../../plugins/thread/plugin.json';
import todoManifest from '../../plugins/todo/plugin.json';
import voiceInputManifest from '../../plugins/voice-input/plugin.json';
import webSearchManifest from '../../plugins/web-search/plugin.json';

/**
 * 官方插件的清单目录。
 *
 * 清单来自仓库根 `plugins/<id>/plugin.json`（单一事实来源），入口在 `index.ts` 里静态登记，
 * 因此编译进单二进制后也能用。这里刻意只导入 JSON：配置页的数据层要列出官方插件，
 * 不应该顺带把插件实现（React / Ink）拖进进程。
 */
export const OFFICIAL_PLUGINS_DIR = 'plugins';

export const officialPluginManifests: PluginManifest[] = [
  readManifest(sessionCompactManifest),
  readManifest(sessionInspectManifest),
  readManifest(scheduledTasksManifest),
  readManifest(askManifest),
  readManifest(browserControlManifest),
  readManifest(terminalControlManifest),
  readManifest(micaServerManifest),
  readManifest(commitManifest),
  readManifest(webSearchManifest),
  readManifest(todoManifest),
  readManifest(sessionRenameManifest),
  readManifest(sessionTagsManifest),
  readManifest(sshManifest),
  readManifest(subagentManifest),
  readManifest(computerUseManifest),
  readManifest(connectionsManifest),
  readManifest(floatingWindowManifest),
  readManifest(globalSearchManifest),
  readManifest(goalManifest),
  readManifest(maccyManifest),
  readManifest(quickButtonsManifest),
  readManifest(replyDigestManifest),
  readManifest(scheduleManifest),
  readManifest(threadManifest),
  readManifest(voiceInputManifest),
];

export const officialPluginIds = new Set(officialPluginManifests.map((manifest) => manifest.id));

/** 清单声明 `defaultDisabled` 的官方插件：装好先不装配，用户在插件页启用后才生效。 */
export const officialDefaultDisabledPluginIds = officialPluginManifests
  .filter((manifest) => manifest.defaultDisabled)
  .map((manifest) => manifest.id);

function readManifest(entry: unknown): PluginManifest {
  const result = parsePluginManifest(entry);
  if (!result.ok) throw new Error(`官方插件清单无效：${result.error}`);
  return result.manifest;
}
