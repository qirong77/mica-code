/**
 * 工具行左侧的 emoji。
 *
 * 事实来源仍然是工具自己的声明（`MicaTool.icon` / `ctx.tools.register(tool, { icon })`），
 * 但界面不能因为一个工具没声明就画齿轮：历史消息里的工具可能属于一个已经停用的插件，
 * 模型也可能调一个当前注册表里没有的名字（`list` / `ls` 这类）。所以查不到声明时，
 * 这里按**工具名里的语义词**推断一个 emoji（`list*` → 📂、`ssh*` → 🖥️、`read*` → 📖…）。
 *
 * 这不是第二张名字→emoji 的表：它不列具体工具名，只按词根分类；工具声明永远优先。
 * 连词根都认不出来的（外部插件用了一个纯代号）退回 `FALLBACK_TOOL_ICON`——一块拼图，
 * 表示「别人带来的能力」，不再是看起来像设置入口的齿轮。
 */
export const FALLBACK_TOOL_ICON = '🧩';

/** MCP server 提供的工具：图标表达的是「来源」，不是单个工具，所以统一一个插头。 */
export const MCP_TOOL_ICON = '🔌';

/** 按工具名查已声明的 emoji（注册表用）；查不到返回 undefined。 */
export type ToolIconLookup = (name: string) => string | undefined;

/**
 * 已经退役的兜底图标。
 *
 * 旧的投影文件和第三方插件里可能还写着它。齿轮看起来像一个可点的设置入口，而且所有
 * 没声明图标的工具都长成一样；遇到它时当作「没声明」，继续走语义推断。
 */
const RETIRED_TOOL_ICONS = new Set(['⚙️', '⚙', '⚙︎']);

type ToolIconRule = readonly [readonly string[], string];

/**
 * 词根 → emoji。顺序即优先级：越具体的语义越靠前（`read_image` 先命中 image，
 * `background_tasks_read` 先命中 background）。
 *
 * 只放**通用动词 / 名词**，不放具体工具名；新增工具仍然应该在自己的声明里给图标，
 * 这张表只负责「名字里已经写清楚了它在干什么」的兜底。
 */
const TOOL_ICON_RULES: readonly ToolIconRule[] = [
  [['skill'], '✨'],
  [['subagent', 'agent', 'delegate', 'worker'], '🤖'],
  [['todo', 'plan', 'checklist'], '📝'],
  [['ask', 'question', 'confirm'], '❓'],
  [['wait', 'sleep', 'delay', 'timeout', 'retry'], '⏳'],
  [['image', 'images', 'photo', 'photos', 'picture', 'pictures', 'screenshot', 'screenshots', 'ocr', 'vision'], '📷'],
  [['video', 'videos', 'movie', 'movies', 'frame', 'frames'], '🎬'],
  [['audio', 'audios', 'speech', 'voice', 'sound'], '🔊'],
  [
    ['ssh', 'scp', 'remote', 'host', 'hosts', 'server', 'servers', 'machine', 'machines', 'device', 'devices', 'vps'],
    '🖥️',
  ],
  [['computer', 'mouse', 'cursor', 'click', 'keyboard'], '🖱️'],
  [['search', 'searches', 'grep', 'rg', 'find', 'query', 'queries', 'lookup', 'scan'], '🔍'],
  [['fetch', 'http', 'url', 'download', 'upload', 'request', 'curl', 'wget'], '🔗'],
  [['web', 'browser', 'page', 'tab', 'cookie'], '🌐'],
  [['shell', 'bash', 'zsh', 'exec', 'command', 'terminal', 'process', 'spawn'], '⚡️'],
  [['start', 'launch', 'run'], '⚡️'],
  [['background', 'task', 'tasks', 'job', 'jobs'], '📋'],
  [['list', 'ls', 'glob', 'dir', 'directory', 'folder', 'tree'], '📂'],
  [['read', 'load', 'open', 'cat', 'view', 'inspect', 'show', 'head', 'tail'], '📖'],
  [['write', 'save', 'create', 'append', 'mkdir', 'touch'], '✍️'],
  [['edit', 'patch', 'update', 'modify', 'replace', 'apply'], '🩹'],
  [['delete', 'remove', 'rm', 'unlink', 'drop', 'trash', 'clear'], '🗑️'],
  [['kill', 'stop', 'abort', 'cancel', 'terminate'], '🛑'],
  [['git', 'commit', 'commits', 'diff', 'diffs', 'branch', 'branches', 'merge', 'rebase', 'stash'], '🌿'],
  [['test', 'tests', 'spec', 'specs', 'lint', 'check', 'checks', 'assert'], '🧪'],
  [['db', 'database', 'sql', 'table', 'tables', 'schema'], '🗃️'],
  [['mail', 'email', 'inbox'], '📧'],
  [['message', 'messages', 'chat', 'chats', 'send', 'reply', 'dm', 'slack'], '💬'],
  [
    ['button', 'buttons', 'menu', 'menus', 'panel', 'panels', 'ui', 'uis', 'widget', 'widgets', 'action', 'actions'],
    '🔘',
  ],
  [
    [
      'session',
      'sessions',
      'conversation',
      'conversations',
      'peer',
      'peers',
      'people',
      'user',
      'users',
      'team',
      'teams',
      'member',
      'members',
    ],
    '👥',
  ],
  [['calendar', 'schedule', 'date', 'dates', 'time', 'reminder', 'reminders', 'event', 'events', 'cron'], '📅'],
  [['memory', 'memories', 'note', 'notes', 'memo', 'memos', 'knowledge', 'remember'], '🧠'],
  [['token', 'tokens', 'key', 'keys', 'secret', 'secrets', 'auth', 'password', 'credential', 'credentials'], '🔑'],
  [['log', 'logs', 'monitor', 'status', 'health', 'stat', 'stats', 'metric'], '📋'],
  [['doc', 'docs', 'document', 'documents', 'markdown', 'readme', 'text', 'pdf'], '📄'],
  [['json', 'yaml', 'toml', 'config', 'setting', 'preference'], '🛠️'],
  [['translate', 'language', 'locale'], '🌐'],
  [['weather'], '🌤️'],
  [['plugin', 'plugins', 'extension', 'extensions', 'addon', 'addons', 'tool', 'tools'], '🧩'],
  [['npm', 'pnpm', 'yarn', 'bun', 'pip', 'cargo', 'package', 'packages'], '📦'],
  [['docker'], '🐳'],
  [['kubectl', 'k8s', 'helm', 'kubernetes'], '☸️'],
  [['node', 'python', 'python3', 'ruby', 'deno', 'code'], '💻'],
];

/** 把 `readFile` / `read-file` / `read.file` 统一成按词根匹配的 `read_file` 形态。 */
function toolNameTokens(name: string): string[] {
  return String(name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** 只按工具名的语义词推断图标；认不出来时返回 `FALLBACK_TOOL_ICON`。 */
export function inferToolIcon(name: string | null | undefined): string {
  const raw = String(name ?? '').trim();
  if (!raw) return FALLBACK_TOOL_ICON;
  if (raw.toLowerCase().startsWith('mcp__')) return MCP_TOOL_ICON;
  const tokens = new Set(toolNameTokens(raw));
  if (tokens.size === 0) return FALLBACK_TOOL_ICON;
  const has = (...words: string[]) => words.some((word) => tokens.has(word));
  // 后台任务族同名不同动词：启动 / 读输出 / 终止各用各的图标，别整族一个 📋。
  if (has('background')) {
    if (has('kill', 'stop', 'abort', 'cancel', 'terminate')) return '🛑';
    if (has('read', 'output', 'result', 'log', 'logs')) return '📄';
    if (has('start', 'run', 'launch', 'spawn')) return '⚡️';
  }
  for (const [words, icon] of TOOL_ICON_RULES) {
    if (words.some((word) => tokens.has(word))) return icon;
  }
  return FALLBACK_TOOL_ICON;
}

/**
 * 工具行左侧的 emoji：声明优先，其次按名字推断，最后才是拼图。
 *
 * - MCP 前缀统一成插头：`mcp__server__tool` 的图标与名字无关。
 * - 声明成齿轮的旧值当作没声明（见 `RETIRED_TOOL_ICONS`）。
 * - 永远不返回空串，否则各行的文字起点会错位。
 */
export function toolIcon(name: string | null | undefined, lookup?: ToolIconLookup): string {
  const raw = String(name ?? '').trim();
  if (!raw) return FALLBACK_TOOL_ICON;
  if (raw.toLowerCase().startsWith('mcp__')) return MCP_TOOL_ICON;
  const declared = (lookup?.(raw) ?? '').trim();
  if (declared && !RETIRED_TOOL_ICONS.has(declared)) return declared;
  return inferToolIcon(raw);
}
