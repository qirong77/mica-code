import type {
  PluginPanelAction,
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelHandler,
  PluginPanelPlanItem,
  PluginPanelSection,
  PluginPanelSubmenu,
  PluginPanelSubmenuItem,
  PluginPanelView,
} from '@packages/mica-plugin/index.js';
import type { ThreadRepository } from './repository.js';
import type { ThreadBinding } from './state.js';
import {
  clip,
  oneLine,
  parseRecentRecords,
  parseThreadSections,
  sectionBody,
  type Thread,
  type ThreadRecentEntry,
} from './store.js';

export type ThreadPanelDeps = {
  repo: ThreadRepository;
  /** 当前会话绑定的 Thread（面板视图与动作都作用在它上面）。 */
  currentBinding(): ThreadBinding | undefined;
  /** 绑定并锁定；已有绑定时同一个 Thread 返回成功、别的 Thread 返回拒绝原因（本会话不能更换）。 */
  bind(threadId: string): Promise<{ ok: true; name: string } | { ok: false; message: string }>;
};

function taskLine(thread: Thread): string {
  const task = oneLine(sectionBody(thread.threadMd, '要干什么'));
  if (task) return clip(task, 120);
  const first = thread.threadMd
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
  return clip(first || `${thread.recent.length} 条运行记录`, 120);
}

function recordItems(entries: ThreadRecentEntry[], fallbackText: string): PluginPanelPlanItem[] {
  if (!entries.length) {
    return [{ key: 'empty', label: fallbackText, status: 'pending' }];
  }
  return entries.map((entry) => ({
    key: entry.file,
    label: clip(entry.summary, 160),
    detail: entry.time,
    status: 'completed' as const,
  }));
}

/**
 * 「+」菜单里 Thread 的二级菜单：未绑定时列出全部 Thread 选一个；已绑定时会话固定在这个
 * Thread 上，只回显当前项（不可点、没有退出或切换）。
 */
function menuForThreads(threads: Thread[], binding?: ThreadBinding): PluginPanelSubmenu {
  if (binding) {
    return {
      items: [
        {
          action: 'bind',
          key: binding.threadId,
          label: clip(binding.name, 60),
          hint: '已固定',
          selected: true,
          disabled: true,
        },
      ],
    };
  }
  const items: PluginPanelSubmenuItem[] = threads.map((thread) => ({
    action: 'bind',
    key: thread.id,
    label: clip(thread.name, 60),
    hint: clip(taskLine(thread), 48),
  }));
  return items.length ? { items } : { note: '还没有 Thread。在 $MICA_HOME/threads/ 下放一个 thread 目录。' };
}

async function boundView(
  repo: ThreadRepository,
  binding: ThreadBinding,
  threads: Thread[],
): Promise<PluginPanelView> {
  let thread: Thread | undefined;
  let readError = '';
  try {
    thread = await repo.load(binding.threadId);
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }
  const threadMd = thread?.threadMd ?? binding.snapshot;
  const entries = thread ? thread.recent : parseRecentRecords(threadMd);
  const sections: PluginPanelSection[] = parseThreadSections(threadMd)
    .filter((section) => section.title !== '最近做了些什么' && section.body)
    .map((section) => ({ title: section.title, text: clip(section.body, 6000) }));
  if (!thread) {
    sections.push(
      readError
        ? {
            title: '读取失败',
            text: `读取 thread「${binding.threadId}」失败：${readError}。下面显示的是进入本次运行时的快照。`,
          }
        : {
            title: '文件缺失',
            text: `找不到 thread「${binding.threadId}」的文件（thread.md 或 meta.json 缺失、损坏，或云端没有这份 thread）。上面显示的是进入本次运行时的快照；可以退出模式，或把文件补回来。`,
          },
    );
  }
  if (!sections.length) sections.push({ title: 'thread.md', text: clip(threadMd, 6000) });

  // 会话的 Thread 已固定：底部只有「最新记录」，没有退出或切换（要换 Thread 请新开会话）。
  const actions: PluginPanelAction[] = [];
  if (entries.length) actions.push({ id: 'latest', label: '最新记录', icon: 'external' });

  return {
    title: 'Thread',
    subtitle: entries.length ? `${entries.length} 条运行记录` : '还没有运行记录',
    status: { label: clip(binding.name, 40), tone: thread ? 'accent' : 'warn' },
    sections,
    plan: {
      title: 'Thread',
      status: clip(binding.name, 40),
      tone: thread ? 'accent' : 'warn',
      itemsTitle: '最近做了些什么',
      showProgress: false,
      items: recordItems(entries, '还没有记录：本轮收尾时写入第一条'),
      actions,
    },
    submenu: menuForThreads(threads, binding),
    // 输入框下方动作栏的小标签（角色选择器旁边）：显示当前 Thread 名，点了打开这个侧栏。
    // 图标用插件清单里的图标（宿主在 tag.icon 缺省时回退到 panel.icon）
    tag: { label: clip(binding.name, 40), title: 'Thread · 本会话已固定，不能更换' },
  };
}

function unboundView(threads: Thread[]): PluginPanelView {
  if (!threads.length) {
    return {
      title: 'Thread',
      status: { label: '没有 Thread', tone: 'muted' },
      sections: [
        {
          title: '还没有 Thread',
          text: '在 $MICA_HOME/threads/ 下放一个 thread 目录（参考 plugins/thread/README.md），或在输入框输入 /thread 看用法。',
        },
      ],
    };
  }
  return {
    title: 'Thread',
    subtitle: `${threads.length} 个可选的 Thread`,
    status: { label: '未选择', tone: 'muted' },
    sections: [
      {
        title: '怎么用',
        text: '从输入框左下角「+」菜单 → Thread 选一个，或直接点下面的 Thread。本会话选定后就固定、不能更换；跨运行的记忆来自 thread.md 与 records/。',
      },
    ],
    plan: {
      title: '选择 Thread',
      status: '未选择',
      tone: 'muted',
      defaultOpen: false,
      itemsTitle: '可选的 Thread',
      showProgress: false,
      items: threads.map((thread) => ({
        key: thread.id,
        label: clip(thread.name, 160),
        detail: taskLine(thread),
        status: 'pending' as const,
      })),
      actions: threads.slice(0, 7).map((thread, index) => ({
        id: 'bind',
        key: thread.id,
        label: clip(thread.name, 24),
        hint: taskLine(thread),
        tone: index === 0 ? ('primary' as const) : ('default' as const),
      })),
    },
    submenu: menuForThreads(threads),
  };
}

function errorView(error: unknown): PluginPanelView {
  const message = error instanceof Error ? error.message : String(error);
  return {
    title: 'Thread',
    status: { label: '读取失败', tone: 'error' },
    sections: [{ title: '读取失败', text: `读取 Thread 失败：${message}` }],
  };
}

export function createThreadPanel(deps: ThreadPanelDeps): PluginPanelHandler {
  const view = async (): Promise<PluginPanelView> => {
    const binding = deps.currentBinding();
    let threads: Thread[];
    try {
      threads = await deps.repo.list();
    } catch (error) {
      if (!binding) return errorView(error);
      threads = [];
    }
    if (!binding) return unboundView(threads);
    return boundView(deps.repo, binding, threads);
  };

  const action = async (input: PluginPanelActionInput): Promise<PluginPanelActionResult | void> => {
    const { action: id, key } = input;
    if (id === 'bind') {
      if (!key) return { message: '缺少要选择的 Thread。' };
      const result = await deps.bind(key);
      return {
        message: result.ok ? `已进入 Thread：${result.name}` : result.message,
      };
    }
    const binding = deps.currentBinding();
    if (id === 'off') {
      if (!binding) return { message: '当前会话没有绑定 Thread。' };
      return { message: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能退出或更换。` };
    }
    if (!binding) return { message: '当前会话没有绑定 Thread。' };
    if (id === 'latest') {
      let thread: Thread | undefined;
      let readError = '';
      try {
        thread = await deps.repo.load(binding.threadId);
      } catch (error) {
        readError = error instanceof Error ? error.message : String(error);
      }
      if (readError) return { message: `读取 Thread 失败：${readError}` };
      const entries = thread ? thread.recent : parseRecentRecords(binding.snapshot);
      const file = entries[0]?.file;
      if (!file) return { message: '还没有运行记录。' };
      const content = await deps.repo.readPath(binding.threadId, file);
      const title = file.split('/').pop() || file;
      return { dialog: { title, subtitle: `${binding.name} · ${file}`, markdown: content } };
    }
    return { message: `未知操作：${id}` };
  };

  return { view, action };
}
