import type {
  PluginPanelDialogAction,
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelHandler,
  PluginPanelPlanItem,
  PluginPanelSection,
  PluginPanelSubmenu,
  PluginPanelSubmenuItem,
  PluginPanelView,
} from '@packages/mica-plugin/index.js';
import { orderedRecords, recentHandoff } from './handoff.js';
import type { ThreadRepository } from './repository.js';
import type { ThreadBinding } from './state.js';
import {
  clip,
  isRecordPath,
  MAX_READ_CHARS,
  oneLine,
  parseRecentRecords,
  parseThreadSections,
  sectionBody,
  threadMdFromFields,
  type Thread,
  type ThreadRecentEntry,
} from './store.js';

export type ThreadPanelDeps = {
  repo: ThreadRepository;
  /** 当前会话绑定的 Thread（面板视图与动作都作用在它上面）。 */
  currentBinding(): ThreadBinding | undefined;
  /** 绑定并锁定；已有绑定时同一个 Thread 返回成功、别的 Thread 返回拒绝原因（本会话不能更换）。 */
  bind(threadId: string): Promise<{ ok: true; name: string } | { ok: false; message: string }>;
  /**
   * 这次绑定能不能取消：本会话还没有跑过一轮（没有已提交的用户/助手消息）时绑定只是
   * 「选好了还没用」，可以反悔；跑过一轮之后提示词已经带过 thread.md 快照、收尾也可能
   * 已经写下记录，就不能再退。缺省（没实现的宿主）一律视为不可取消。
   */
  canClearBinding?(): boolean;
  /** 取消当前绑定并清掉会话状态；不可取消时回拒绝原因，事实判定与 `canClearBinding` 同源。 */
  unbind?(): { ok: true; name: string } | { ok: false; message: string };
};

function taskLine(thread: Thread): string {
  const task = oneLine(sectionBody(thread.threadMd, '目标'));
  if (task) return clip(task, 120);
  const first = thread.threadMd
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('#'));
  return clip(first || `${thread.recent.length} 条运行记录`, 120);
}

function recordItems(entries: ThreadRecentEntry[], available: boolean): PluginPanelPlanItem[] {
  return entries.map((entry) => {
    const auto = entry.summary.startsWith('自动记录：');
    return {
      key: entry.file,
      label: clip(entry.summary.replace(/^自动记录：/, '') || '未总结', 160),
      detail: `${entry.time}${auto ? ' · 自动补记' : ''}`,
      status: 'completed',
      ...(available && isRecordPath(entry.file) ? { action: 'record' } : {}),
    };
  });
}

const RECENT_TITLE = '最近记录';

function recordDialog(thread: Thread, file: string): PluginPanelActionResult {
  const content = thread.records.read(file);
  if (!content) return { message: '这条记录已缺失或无法读取。' };
  const files = orderedRecords(thread);
  const index = files.indexOf(file);
  const actions: PluginPanelDialogAction[] = [];
  if (index >= 0 && index + 1 < files.length) actions.push({ id: 'record', key: files[index + 1]!, label: '更早一条' });
  if (index > 0) actions.push({ id: 'record', key: files[index - 1]!, label: '更新一条' });
  const heading = /^# (\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?: · (.+))?\r?\n/.exec(content);
  return {
    dialog: {
      title: heading?.[1] ?? '运行记录',
      subtitle: [thread.name, heading?.[2]].filter(Boolean).join(' · '),
      markdown: clip(content.slice(heading?.[0].length ?? 0).trim() || content, MAX_READ_CHARS),
      actions,
    },
  };
}

/**
 * 「+」菜单里 Thread 的二级菜单：未绑定时列出全部 Thread 选一个；已绑定时回显当前项
 * （不可点）。还没跑过一轮时多给一项「取消绑定」——这次绑定还没生效，可以反悔；跑过
 * 一轮之后固定，只回显、没有退出或切换。末尾的「新建」入口在已绑定时仍在、只是禁用。
 */
function menuForThreads(
  threads: Thread[],
  binding?: ThreadBinding,
  clearable = false,
): PluginPanelSubmenu {
  if (binding) {
    return {
      items: [
        {
          action: 'bind',
          key: binding.threadId,
          label: clip(binding.name, 60),
          hint: clearable ? '已绑定' : '已固定',
          selected: true,
          disabled: true,
        },
        ...(clearable
          ? [{ action: 'off', label: `取消绑定「${clip(binding.name, 30)}」` }]
          : []),
        {
          action: 'new',
          label: '＋ 新建 Thread…',
          hint: clearable ? '先取消当前绑定' : '本会话已固定',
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
  // 二级菜单末尾的「新建」入口：宿主执行 `new` 动作成功后打开这个插件的面板，里面是新建表单。
  items.push({ action: 'new', label: '＋ 新建 Thread…' });
  return { items };
}

async function boundView(
  repo: ThreadRepository,
  binding: ThreadBinding,
  threads: Thread[],
  preloaded?: Thread,
  allowLoad = false,
  clearable = false,
): Promise<PluginPanelView> {
  // 列表里的 Thread 已经带着完整文档（云端 /v1/threads 一次返回全部文件），命中就不必
  // 再按 id 单独 load 一遍——那一趟在公网会话服务上就是一次完整的往返。
  let thread: Thread | undefined = preloaded;
  let readError = '';
  if (!thread && allowLoad) {
    try {
      thread = await repo.load(binding.threadId);
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
  }
  const threadMd = thread?.threadMd ?? binding.snapshot;
  const { entries, leftovers } = thread ? recentHandoff(thread) : { entries: parseRecentRecords(threadMd), leftovers: '' };
  const name = thread?.name ?? binding.name;
  const sections: PluginPanelSection[] = [];
  if (!thread) {
    sections.push({
      title: readError ? '读取失败' : '文件缺失',
      text: `${readError || '找不到这份 Thread。'} 当前显示绑定时的快照。`,
    });
  } else if (leftovers) {
    sections.push({ title: '上次遗留', text: clip(leftovers, 100) });
  } else if (!entries.length) {
    sections.push({ title: RECENT_TITLE, text: '暂无记录。第一轮结束后会显示在这里。' });
  }
  for (const { title, body } of parseThreadSections(threadMd)) {
    if (title === RECENT_TITLE || !body || body === '-' || body === '（未填写）') continue;
    const count = body.match(/^[-*]\s+/gm)?.length;
    sections.push({
      title: clip(title, 60),
      ...(title === '遗留事项' ? { subtitle: '手动维护' } : count ? { subtitle: `${count} 项` } : {}),
      markdown: body,
      collapsed: entries.length > 0 || title !== '目标',
    });
  }
  return {
    title: name,
    subtitle: thread ? `共 ${thread.meta.recordCount} 条` : '快照',
    ...(!thread ? { status: { label: '快照', tone: 'warn' as const } } : {}),
    sections,
    plan: {
      title: 'Thread',
      status: clip(name, 40),
      defaultOpen: false,
      itemsTitle: RECENT_TITLE,
      showProgress: false,
      items: recordItems(entries, Boolean(thread)),
    },
    submenu: menuForThreads(threads, binding, clearable),
    // 输入框下方动作栏的小标签（角色选择器旁边）：显示当前 Thread 名，点了打开这个侧栏。
    // 还没跑过一轮时标签多一枚 ×（`tag.clear`）：点它取消绑定，不打开侧栏。跑过一轮后
    // 绑定生效，标签只剩开/关侧栏，悬停说明也回到「已固定」。
    // 图标用插件清单里的图标（宿主在 tag.icon 缺省时回退到 panel.icon）
    tag: clearable
      ? {
          label: clip(name, 40),
          title: 'Thread · 点击开/关侧栏；右上角 × 取消绑定（尚未开始运行）',
          clear: { action: 'off', label: `取消绑定「${clip(name, 40)}」` },
        }
      : { label: clip(name, 40), title: 'Thread · 本会话已固定，不能更换；点击开/关侧栏' },
  };
}

function unboundView(threads: Thread[]): PluginPanelView {
  // 未绑定没有侧栏入口（清单 planTrigger: false，没有 tag）：面板只在「+」菜单点了「新建 Thread…」后被宿主打开。
  // 视图走计划侧栏的表单样式（没有验收清单：`plan.items` 为空，`PlanDetails` 跳过清单块），字段值随底部按钮提交。
  return {
    title: 'Thread',
    status: { label: '新建', tone: 'accent' },
    sections: [
      {
        title: '新建 Thread',
        text: '填写目标与约束。创建后本会话固定使用该 Thread，不可更换。',
      },
      {
        title: '基本信息',
        fields: [
          { key: 'name', label: '名称', placeholder: '示例：桌面端性能优化', value: '' },
          { key: 'goal', label: '目标', placeholder: '该 Thread 的目标与完成标准', value: '' },
          { key: 'paths', label: '运行路径', type: 'list', placeholder: '仓库或目录路径', value: '' },
          { key: 'constraints', label: '约束与验证', placeholder: '禁止改动项、验证命令（选填）', value: '' },
        ],
      },
    ],
    plan: {
      title: 'Thread',
      status: '新建',
      tone: 'accent',
      showProgress: false,
      items: [],
      actions: [{ id: 'create', label: '创建并进入', icon: 'check', tone: 'primary' }],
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
    let listFailed = false;
    try {
      threads = await deps.repo.list();
    } catch (error) {
      if (!binding) return errorView(error);
      threads = [];
      listFailed = true;
    }
    if (!binding) return unboundView(threads);
    const clearable = Boolean(deps.canClearBinding?.());
    const listed = threads.find((thread) => thread.id === binding.threadId);
    if (listed) return boundView(deps.repo, binding, threads, listed, false, clearable);
    // 列表成功却没有这一条：Thread 确实已缺失，不用再单独 load；只有列表请求失败时
    // 才退回按 id 读一次，别把一次列表故障显示成「文件缺失」。
    return boundView(deps.repo, binding, threads, undefined, listFailed, clearable);
  };

  const action = async (input: PluginPanelActionInput): Promise<PluginPanelActionResult | void> => {
    const { action: id, key } = input;
    if (id === 'new') {
      if (deps.currentBinding()) {
        return { message: '当前会话的 Thread 已固定，本会话内不能新建或更换。' };
      }
      // 宿主在动作成功后打开本插件面板：未绑定的视图就是新建表单（sections + editor）。
      return;
    }
    if (id === 'create') {
      if (deps.currentBinding()) {
        return { message: '当前会话的 Thread 已固定，本会话内不能新建或更换。' };
      }
      let thread: Thread;
      try {
        thread = await deps.repo.create(threadMdFromFields(input.values ?? {}));
      } catch (error) {
        return { message: `新建 Thread 失败：${error instanceof Error ? error.message : String(error)}` };
      }
      const bound = await deps.bind(thread.id);
      return {
        message: bound.ok
          ? `已创建并进入 Thread：${thread.name}`
          : `已创建 Thread「${thread.name}」，但${bound.message}`,
      };
    }
    if (id === 'bind') {
      if (!key) return { message: '缺少要选择的 Thread。' };
      const result = await deps.bind(key);
      if (!result.ok) return { message: result.message };
      // 选已有 Thread 只绑定、不自动弹出右侧侧栏；新建表单（new）仍由宿主打开面板。
      return { message: `已进入 Thread：${result.name}`, openPanel: false };
    }
    const binding = deps.currentBinding();
    if (id === 'off') {
      if (!binding) return { message: '当前会话没有绑定 Thread。' };
      const result = deps.unbind
        ? deps.unbind()
        : {
            ok: false as const,
            message: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能退出或更换。`,
          };
      if (!result.ok) return { message: result.message };
      // 取消绑定只改状态、不弹侧栏：标签随状态变化消息消失，面板若开着也由宿主收起。
      return { message: `已取消绑定 Thread「${result.name}」。`, openPanel: false };
    }
    if (!binding) return { message: '当前会话没有绑定 Thread。' };
    if (id === 'record') {
      if (!key || !isRecordPath(key)) return { message: '记录路径无效。' };
      try {
        const thread = await deps.repo.load(binding.threadId);
        if (!thread) return { message: '找不到当前 Thread。' };
        return recordDialog(thread, key);
      } catch (error) {
        return { message: `读取记录失败，${error instanceof Error ? error.message : String(error)}` };
      }
    }
    return { message: `未知操作：${id}` };
  };

  return { view, action };
}
