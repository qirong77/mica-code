import type {
  PluginPanelAction,
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelField,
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
  const task = oneLine(sectionBody(thread.threadMd, '目标'));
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

const RECENT_TITLE = '最近记录';
/** 新建表单里那三只输入框对应的 thread.md 小节（第一只「名称」在 meta.json 里）。 */
const TEMPLATE_FIELDS = [
  { key: 'goal', label: '目标', section: '目标', placeholder: '未填写', type: 'text' },
  { key: 'paths', label: '运行路径', section: '运行路径', placeholder: '未填写', type: 'list' },
  { key: 'constraints', label: '约束与验证', section: '约束与验证', placeholder: '未填写', type: 'text' },
] as const;

/** 「运行路径」小节是 bullet 列表（也接受没有 `- ` 前缀的纯行）：拆成一项一项。 */
function pathItems(body: string): string[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean);
}

/**
 * 「+」菜单里 Thread 的二级菜单：未绑定时列出全部 Thread 选一个；已绑定时会话固定在这个
 * Thread 上，回显当前项（不可点、没有切换），末尾的「新建」入口仍在、只是禁用。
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
        { action: 'new', label: '＋ 新建 Thread…', hint: '本会话已固定', disabled: true },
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
  const entries = thread ? thread.recent : parseRecentRecords(threadMd);
  const parsed = parseThreadSections(threadMd);
  const bodyOf = (title: string) => parsed.find((section) => section.title === title)?.body ?? '';
  // 保存之后的侧栏是一张「填好的模板」：新建表单那几只输入框原样保留、只是禁用，
  // 值来自 thread.md 与 meta.json；其余小节（遗留事项、资源…）也按模板字段铺开。
  const basicFields: PluginPanelField[] = [
    {
      key: 'name',
      label: '名称',
      value: clip(thread?.name ?? binding.name, 60),
      placeholder: '未填写',
      disabled: true,
    },
    ...TEMPLATE_FIELDS.map((field) => {
      const body = bodyOf(field.section);
      // 正文是 bullet 列表的小节（示例里的「约束与验证」就是这样）也按列表项铺开；
      // 运行路径始终是列表。
      const list = field.type === 'list' || /^\s*[-*]\s+/.test(body.trim());
      const value = list ? pathItems(body).join('\n') : clip(body, 4000);
      return {
        key: field.key,
        label: field.label,
        type: list ? ('list' as const) : ('text' as const),
        value: clip(value, 4000),
        placeholder: field.placeholder,
        disabled: true,
      };
    }),
  ];
  const sections: PluginPanelSection[] = [{ title: '基本信息', fields: basicFields }];
  for (const section of parsed) {
    if (section.title === RECENT_TITLE || !section.body) continue;
    if (TEMPLATE_FIELDS.some((field) => field.section === section.title)) continue;
    // bullet 小节（遗留事项、资源…）也按列表项展示；其余照旧是一块禁用正文。
    const list = /^\s*[-*]\s+/.test(section.body);
    const field: PluginPanelField = list
      ? { key: 'body', label: '', type: 'list', value: clip(pathItems(section.body).join('\n'), 4000), disabled: true }
      : { key: 'body', label: '', value: clip(section.body, 4000), disabled: true };
    sections.push({ title: clip(section.title, 60), fields: [field] });
  }
  if (!thread) {
    sections.push(
      readError
        ? {
            title: '读取失败',
            text: `读取 thread「${binding.threadId}」失败：${readError}。上面显示的是注入提示词的快照。`,
          }
        : {
            title: '文件缺失',
            text: `找不到 thread「${binding.threadId}」的文件（thread.md 或 meta.json 缺失、损坏，或云端没有这份 thread）。上面显示的是注入提示词的快照；把文件补回来即可恢复。`,
          },
    );
  }

  // 会话的 Thread 已固定：底部只有「最新记录」，没有退出或切换（要换 Thread 请新开会话）。
  const actions: PluginPanelAction[] = [];
  if (entries.length) actions.push({ id: 'latest', label: '最新记录', icon: 'external' });

  return {
    title: 'Thread',
    subtitle: entries.length ? `${entries.length} 条运行记录` : '',
    status: { label: clip(binding.name, 40), tone: thread ? 'accent' : 'warn' },
    sections,
    plan: {
      title: 'Thread',
      status: clip(binding.name, 40),
      tone: thread ? 'accent' : 'warn',
      // 已绑定的侧栏由输入框下方的 Thread 标签开关，不在视图首次出现时自动弹开
      // （选已有 Thread 只绑定，新建时才由宿主打开新建表单）。
      defaultOpen: false,
      itemsTitle: RECENT_TITLE,
      showProgress: false,
      items: recordItems(entries, '暂无记录，本轮结束时写入'),
      actions,
    },
    submenu: menuForThreads(threads, binding),
    // 输入框下方动作栏的小标签（角色选择器旁边）：显示当前 Thread 名，点了打开这个侧栏。
    // 图标用插件清单里的图标（宿主在 tag.icon 缺省时回退到 panel.icon）
    tag: { label: clip(binding.name, 40), title: 'Thread · 本会话已固定，不能更换；点击开/关侧栏' },
  };
}

/** 新建表单（名称 / 目标 / 运行路径 / 约束与验证）→ 一份 thread.md。 */
function threadMdFromFields(values: Record<string, string>): string {
  const name = String(values.name ?? '').trim();
  if (!name) throw new Error('请填写名称');
  const goal = String(values.goal ?? '').trim();
  const paths = pathItems(String(values.paths ?? ''));
  const constraints = String(values.constraints ?? '').trim();
  return [
    `# ${name}`,
    '',
    '## 目标',
    goal || '（未填写）',
    '',
    '## 最近记录',
    '',
    '## 运行路径',
    paths.length ? paths.map((item) => `- ${item}`).join('\n') : '-',
    '',
    '## 约束与验证',
    constraints || '-',
    '',
  ].join('\n');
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
    const listed = threads.find((thread) => thread.id === binding.threadId);
    if (listed) return boundView(deps.repo, binding, threads, listed);
    // 列表成功却没有这一条：Thread 确实已缺失，不用再单独 load；只有列表请求失败时
    // 才退回按 id 读一次，别把一次列表故障显示成「文件缺失」。
    return boundView(deps.repo, binding, threads, undefined, listFailed);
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
      if (!file) return { message: '暂无运行记录。' };
      const content = await deps.repo.readPath(binding.threadId, file);
      const title = file.split('/').pop() || file;
      return { dialog: { title, subtitle: `${binding.name} · ${file}`, markdown: content } };
    }
    return { message: `未知操作：${id}` };
  };

  return { view, action };
}
