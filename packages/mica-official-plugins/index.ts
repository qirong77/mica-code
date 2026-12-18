import type { MicaPlugin } from '@packages/mica-plugin/index.js';
import askSetup from '../../plugins/ask/index.js';
import browserControlSetup from '../../plugins/browser-control/index.js';
import commitSetup from '../../plugins/commit/index.js';
import computerUseSetup from '../../plugins/computer-use/index.js';
import connectionsSetup from '../../plugins/connections/index.js';
import floatingWindowSetup from '../../plugins/floatingwindow/index.js';
import globalSearchSetup from '../../plugins/global-search/index.js';
import goalSetup from '../../plugins/goal/index.js';
import maccySetup from '../../plugins/mica-maccy/index.js';
import micaServerSetup from '../../plugins/mica-server/index.js';
import quickButtonsSetup from '../../plugins/quick-buttons/index.js';
import replyDigestSetup from '../../plugins/reply-digest/index.js';
import scheduleSetup from '../../plugins/schedule/index.js';
import scheduledTasksSetup from '../../plugins/scheduled-tasks/index.js';
import sessionCompactSetup from '../../plugins/session-compact/index.js';
import sessionInspectSetup from '../../plugins/session-inspect/index.js';
import sessionRenameSetup from '../../plugins/session-rename/index.js';
import sessionTagsSetup from '../../plugins/session-tags/index.js';
import sshSetup from '../../plugins/ssh/index.js';
import subagentSetup from '../../plugins/subagent/index.js';
import terminalControlSetup from '../../plugins/terminal-control/index.js';
import threadSetup from '../../plugins/thread/index.js';
import todoSetup from '../../plugins/todo/index.js';
import voiceInputSetup from '../../plugins/voice-input/index.js';
import webSearchSetup from '../../plugins/web-search/index.js';
import { officialPluginManifests } from './manifests.js';

export {
  OFFICIAL_PLUGINS_DIR,
  officialDefaultDisabledPluginIds,
  officialPluginIds,
  officialPluginManifests,
} from './manifests.js';

/**
 * 官方插件（入口 + 清单）的静态登记表。
 *
 * 只有真正要跑插件的地方（CLI 交互启动、headless）才导入这个入口：它把插件的实现一起拉
 * 进来。只想列清单的地方用 `./manifests.js`。
 */
const officialSetups: Record<string, MicaPlugin['setup']> = {
  'session-compact': sessionCompactSetup,
  'session-inspect': sessionInspectSetup,
  'scheduled-tasks': scheduledTasksSetup,
  ask: askSetup,
  'browser-control': browserControlSetup,
  'terminal-control': terminalControlSetup,
  'mica-server': micaServerSetup,
  commit: commitSetup,
  'web-search': webSearchSetup,
  todo: todoSetup,
  'session-rename': sessionRenameSetup,
  'session-tags': sessionTagsSetup,
  ssh: sshSetup,
  subagent: subagentSetup,
  'computer-use': computerUseSetup,
  connections: connectionsSetup,
  floatingwindow: floatingWindowSetup,
  'global-search': globalSearchSetup,
  goal: goalSetup,
  'mica-maccy': maccySetup,
  'quick-buttons': quickButtonsSetup,
  'reply-digest': replyDigestSetup,
  schedule: scheduleSetup,
  thread: threadSetup,
  'voice-input': voiceInputSetup,
};

export const officialPlugins: MicaPlugin[] = officialPluginManifests.map((manifest) => {
  const setup = officialSetups[manifest.id];
  if (!setup) throw new Error(`官方插件缺少入口登记：${manifest.id}`);
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    priority: manifest.priority,
    dependencies: manifest.dependencies.length > 0 ? manifest.dependencies : undefined,
    required: manifest.required,
    manifest,
    setup,
  };
});
