import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePluginPanelView, type PluginPanelActionResult } from '@packages/mica-plugin/index.js';
import { automaticSummary, recentHandoff, searchRecords } from './handoff.js';
import { createThreadPanel } from './panel.js';
import { LocalThreadRepository } from './repository.js';
import setup from './index.js';
import { renderThreadPrompt } from './prompt.js';
import { makeBinding, parseThreadArgs, restoreBinding, SNAPSHOT_REFRESH_MS } from './state.js';
import {
  appendRecord,
  insertRecentLine,
  listThreads,
  loadThread,
  parseRecentRecords,
  readThreadPath,
  saveThreadMd,
} from './store.js';
import { ThreadCreateTool, ThreadReadTool, ThreadRecordWriteTool } from './tools.js';

const EXAMPLE = join(__dirname, 'examples', 'cloud-data-perf');
const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mica-thread-test-'));
  homes.push(dir);
  return dir;
}

/** 把示例 thread 复制进隔离的 $MICA_HOME/threads/。 */
function seed(dir: string, id = 'cloud-data-perf'): void {
  const target = join(dir, 'threads', id);
  mkdirSync(join(target, 'records'), { recursive: true });
  writeFileSync(join(target, 'thread.md'), readFileSync(join(EXAMPLE, 'thread.md'), 'utf8'));
  writeFileSync(join(target, 'meta.json'), readFileSync(join(EXAMPLE, 'meta.json'), 'utf8').replace('cloud-data-perf', id));
  for (const file of ['2026-12-18-1725-piwdlh.md', '2026-12-18-1749-piwdlh.md', '2026-12-18-1756-eqjqrh.md']) {
    writeFileSync(join(target, 'records', file), readFileSync(join(EXAMPLE, 'records', file), 'utf8'));
  }
}

/** 用示例内容在另一个 id 下建一份 thread（可改显示名）。 */
function seedThread(dir: string, id: string, name: string): void {
  seed(dir, id);
  const metaPath = join(dir, 'threads', id, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.name = name;
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('thread store', () => {
  it('loads the example thread and parses its recent-record index', () => {
    const dir = home();
    seed(dir);
    const threads = listThreads(dir);
    expect(threads).toHaveLength(1);
    const thread = threads[0]!;
    expect(thread.name).toBe('云服务端数据性能优化');
    expect(thread.recent).toHaveLength(3);
    expect(thread.recent[0]).toEqual({
      time: '2026-12-18 17:56',
      file: 'records/2026-12-18-1756-eqjqrh.md',
      summary: '落地两处优化：租约重试链限 10s、目录快照复用省 /running 往返；19 测试通过',
    });
  });

  it('keeps only the five newest index lines when inserting', () => {
    let md = '# t\n\n## 最近记录\n\n';
    for (let i = 1; i <= 5; i += 1) md += `- 2026-12-1${i} 10:00 · [records/r${i}.md](records/r${i}.md) — 第 ${i} 条\n`;
    md += '\n## 运行路径\n- 某处\n';
    const next = insertRecentLine(md, '- 2026-12-20 10:00 · [records/r6.md](records/r6.md) — 第 6 条');
    const entries = parseRecentRecords(next);
    expect(entries.map((entry) => entry.summary)).toEqual(['第 6 条', '第 1 条', '第 2 条', '第 3 条', '第 4 条']);
    expect(next).toContain('## 运行路径\n- 某处');
  });

  it('appends a record file, refreshes thread.md and meta.json', () => {
    const dir = home();
    seed(dir);
    const result = appendRecord(
      dir,
      'cloud-data-perf',
      { summary: '验证列表滚动帧时间', done: '改了虚拟列表行高缓存', evidence: '24ms → 11ms', leftovers: 'resize 失效' },
      { now: new Date(2026, 11, 19, 9, 15), sessionId: '20261219T011500Z-abc123' },
    );
    expect(result.file).toBe('records/2026-12-19-0915-abc123.md');
    expect(result.threadMd).toContain('— 验证列表滚动帧时间');
    const record = readFileSync(join(dir, 'threads', 'cloud-data-perf', 'records', '2026-12-19-0915-abc123.md'), 'utf8');
    expect(record).toContain('## 做了什么\n改了虚拟列表行高缓存');
    expect(record).toContain('## 结果与依据\n24ms → 11ms');
    expect(record).toContain('## 遗留\nresize 失效');
    const meta = JSON.parse(readFileSync(join(dir, 'threads', 'cloud-data-perf', 'meta.json'), 'utf8'));
    expect(meta.recordCount).toBe(4);
    const thread = loadThread(dir, 'cloud-data-perf')!;
    expect(thread.recent.map((entry) => entry.summary)[0]).toBe('验证列表滚动帧时间');
    expect(thread.recent).toHaveLength(4);
    expect(parseRecentRecords(result.threadMd)).toHaveLength(4);
  });

  it('rejects path traversal and accepts records listing', () => {
    const dir = home();
    seed(dir);
    expect(readThreadPath(dir, 'cloud-data-perf', '../meta.json')).toContain('路径越界');
    expect(readThreadPath(dir, 'cloud-data-perf', 'records')).toContain('2026-12-18-1756-eqjqrh.md');
    expect(readThreadPath(dir, 'cloud-data-perf', 'records/2026-12-18-1756-eqjqrh.md')).toContain('断连时租约轮询');
    expect(readThreadPath(dir, 'cloud-data-perf', '')).toContain('# 云服务端数据性能优化');
    expect(readThreadPath(dir, 'cloud-data-perf', 'missing.md')).toContain('找不到文件');
  });

  it('saves edited thread.md and rejects an empty document', () => {
    const dir = home();
    seed(dir);
    expect(() => saveThreadMd(dir, 'cloud-data-perf', '   ')).toThrow();
    saveThreadMd(dir, 'cloud-data-perf', '# 改过的标题\n\n## 目标\n新的目标\n');
    expect(loadThread(dir, 'cloud-data-perf')!.threadMd).toContain('新的目标');
  });

  it('treats invalid ids and broken meta as missing threads', () => {
    const dir = home();
    seed(dir);
    expect(loadThread(dir, '../cloud-data-perf')).toBeUndefined();
    writeFileSync(join(dir, 'threads', 'cloud-data-perf', 'meta.json'), '{"version":0}');
    expect(listThreads(dir)).toHaveLength(0);
  });
});

describe('thread binding and /thread arguments', () => {
  it('builds and restores a binding snapshot', () => {
    const dir = home();
    seed(dir);
    const thread = loadThread(dir, 'cloud-data-perf')!;
    const binding = makeBinding(thread, new Date('2026-12-19T01:00:00Z'));
    expect(binding.threadId).toBe('cloud-data-perf');
    expect(binding.snapshot).toContain('## 目标');
    expect(restoreBinding(binding)).toEqual(binding);
    expect(restoreBinding({ version: 1 })).toBeUndefined();
    expect(restoreBinding(null)).toBeUndefined();
  });

  it('binds by name or id, keeps names with spaces, and handles subcommands', () => {
    const dir = home();
    seed(dir);
    const threads = listThreads(dir);
    expect(parseThreadArgs('', threads)).toEqual({ action: 'status' });
    expect(parseThreadArgs('off', threads)).toEqual({ action: 'off' });
    expect(parseThreadArgs('list', threads)).toEqual({ action: 'list' });
    expect(parseThreadArgs('云服务端数据性能优化 修一下列表滚动', threads)).toEqual({
      action: 'bind',
      threadId: 'cloud-data-perf',
      request: '修一下列表滚动',
    });
    expect(parseThreadArgs('云服务端数据性能优化', threads)).toEqual({
      action: 'bind',
      threadId: 'cloud-data-perf',
      request: '',
    });
    expect(parseThreadArgs('cloud-data-perf 测一下', threads)).toEqual({
      action: 'bind',
      threadId: 'cloud-data-perf',
      request: '测一下',
    });
    expect(parseThreadArgs('云服务端数据性能优化x 要求', threads)).toEqual({
      action: 'unknown',
      text: '云服务端数据性能优化x 要求',
    });
  });
});

describe('thread prompt', () => {
  it('自动补记摘录结论，留出明确的中断和无答复状态', () => {
    expect(automaticSummary('## 进度\n- **42** 项通过\n```sh\nprivate\n```', 'completed')).toBe('自动记录：42 项通过');
    expect(automaticSummary('', 'aborted')).toContain('本轮中断。未取得本轮答复');
    expect(automaticSummary('一'.repeat(500), 'error')).toHaveLength(200);
  });

  it('只增强快照，保留手写遗留与索引，不把已完成的上一条遗留搬到后续轮次', () => {
    const dir = home();
    seed(dir);
    const id = 'cloud-data-perf';
    const original = loadThread(dir, id)!;
    const binding = makeBinding(original);
    expect(binding.snapshot).toContain('上次依据（节选） 断连场景');
    expect(binding.snapshot).toContain('上次遗留（节选） 面板冷启动');
    expect(parseRecentRecords(binding.snapshot)).toEqual(original.recent);
    expect(loadThread(dir, id)!.threadMd).toEqual(original.threadMd);
    appendRecord(dir, id, {
      summary: '自动记录：继续吧', done: '本轮（被中断）模型未调用 thread_record_write',
      evidence: '本轮最后答复（节选）：\n## 进展\n已验证 **19** 项。\n## 后续\n检查日志。',
      leftovers: '自动记录未总结；下一次运行可补充或更正。',
    });
    const thread = loadThread(dir, id)!;
    expect(recentHandoff(thread).leftovers).toBe('');
    const next = makeBinding(thread);
    expect(next.snapshot).toContain('自动记录：本轮中断。已验证 19 项。');
    expect(next.snapshot).not.toContain('上次遗留（节选）');
    expect(next.snapshot).toContain('## 遗留事项');
    expect(thread.threadMd).toContain('自动记录：继续吧');
  });

  it('renders nothing when unbound and injects snapshot + rules when bound', () => {
    expect(renderThreadPrompt(undefined)).toBe('');
    const dir = home();
    seed(dir);
    const binding = makeBinding(loadThread(dir, 'cloud-data-perf')!);
    const prompt = renderThreadPrompt(binding);
    expect(prompt).toContain('# Thread · 云服务端数据性能优化');
    expect(prompt).toContain('<thread-md>');
    expect(prompt).toContain('## 目标');
    expect(prompt).toContain('thread_record_write');
  });
});

describe('thread tools', () => {
  function deps(dir: string, owner: object, binding?: ReturnType<typeof makeBinding>) {
    const recorded: unknown[] = [];
    let current: ReturnType<typeof makeBinding> | undefined = binding;
    return {
      deps: {
        repo: new LocalThreadRepository(dir),
        currentBinding: (value: unknown) => (value === owner ? current : undefined),
        captureOwner: (context: unknown) => context,
        markRecorded: (value: unknown) => recorded.push(value),
        sessionIdOf: () => '20261219T011500Z-abc123',
      },
      recorded,
      setBinding(value: ReturnType<typeof makeBinding> | undefined) {
        current = value;
      },
    };
  }

  it('creates a reusable Thread, binds only on request and respects the fixed binding', async () => {
    const dir = home();
    const owner = {};
    const helper = deps(dir, owner);
    const bind = vi.fn(async (id: string) => {
      helper.setBinding(makeBinding(loadThread(dir, id)!));
      return { ok: true as const };
    });
    const tool = new ThreadCreateTool(helper.deps, bind);
    const input = { name: 'Desktop perf', goal: '测量启动耗时', paths: ['apps/desktop', 'packages'], constraints: '记录基线' };
    expect(await tool.execute(input, { context: owner })).toContain('未绑定当前会话');
    expect(bind).not.toHaveBeenCalled();
    const thread = loadThread(dir, 'desktop-perf')!;
    expect(thread.threadMd).toContain('## 目标\n测量启动耗时');
    expect(thread.threadMd).toContain('## 运行路径\n- apps/desktop\n- packages');
    expect(thread.threadMd).toContain('## 约束与验证\n记录基线');
    expect(await tool.execute({ name: 'Other', bind: true }, { context: owner })).toContain('已绑定当前会话');
    expect(bind).toHaveBeenCalledWith('other', owner);
    expect(await tool.execute({ name: 'Blocked' }, { context: owner })).toContain('已固定');
    expect(listThreads(dir)).toHaveLength(2);
  });

  it('reads thread files only when bound', async () => {
    const dir = home();
    seed(dir);
    const owner = {};
    const helper = deps(dir, owner);
    const tool = new ThreadReadTool(helper.deps);
    expect(await tool.execute({}, { context: owner })).toContain('未绑定 Thread');
    helper.setBinding(makeBinding(loadThread(dir, 'cloud-data-perf')!));
    expect(await tool.execute({}, { context: owner })).toContain('# 云服务端数据性能优化');
    expect(await tool.execute({ path: 'records' }, { context: owner })).toContain('2026-12-18-1756-eqjqrh.md');
    expect(await tool.execute({ query: '断连时租约' }, { context: owner })).toContain('records/2026-12-18-1756-eqjqrh.md');
    expect(await tool.execute({ query: '未匹配的词' }, { context: owner })).toContain('未找到匹配');
    expect(await tool.execute({ query: '查询', path: 'records' }, { context: owner })).toContain('单独');
    expect(await tool.execute({ path: '../x' }, { context: owner })).toContain('路径越界');
  });

  it('writes a record and marks the turn as recorded', async () => {
    const dir = home();
    seed(dir);
    const owner = {};
    const helper = deps(dir, owner, makeBinding(loadThread(dir, 'cloud-data-perf')!));
    const tool = new ThreadRecordWriteTool(helper.deps);
    expect(await tool.execute({ summary: '', done: 'x' }, { context: owner })).toContain('写入记录失败');
    const reply = await tool.execute(
      { summary: '补一条记录', done: '验证写入', evidence: '测试通过', leftovers: '无' },
      { context: owner },
    );
    expect(reply).toContain('已写入 records/');
    expect(helper.recorded).toContain(owner);
    expect(loadThread(dir, 'cloud-data-perf')!.recent[0]!.summary).toBe('补一条记录');
  });
});

describe('thread panel', () => {
  function panelFor(
    dir: string,
    initial?: ReturnType<typeof makeBinding>,
    options: { clearable?: boolean } = {},
  ) {
    let binding = initial;
    const handler = createThreadPanel({
      repo: new LocalThreadRepository(dir),
      currentBinding: () => binding,
      bind: async (threadId) => {
        if (binding) {
          if (binding.threadId !== threadId) {
            return { ok: false as const, message: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能更换。` };
          }
          return { ok: true as const, name: binding.name };
        }
        const thread = loadThread(dir, threadId);
        if (!thread) return { ok: false as const, message: '找不到' };
        binding = makeBinding(thread);
        return { ok: true as const, name: thread.name };
      },
      canClearBinding: () => Boolean(options.clearable && binding),
      unbind: () => {
        if (!binding) return { ok: false as const, message: '当前会话没有绑定 Thread。' };
        if (!options.clearable) {
          return {
            ok: false as const,
            message: `当前会话的 Thread 已固定为「${binding.name}」，本会话内不能退出或更换。`,
          };
        }
        const { name } = binding;
        binding = undefined;
        return { ok: true as const, name };
      },
    });
    return { handler, binding: () => binding };
  }

  it('unbound: 无侧栏、无 tag；二级菜单列出 Thread 并在末尾给「新建 Thread…」，面板是新建表单', async () => {
    const dir = home();
    seed(dir);
    const panel = panelFor(dir);
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    expect(view.title).toBe('Thread');
    // 未绑定没有 tag：输入框上方不出现任何 Thread 入口；只有「+」菜单二级菜单，面板被「新建」打开时才显示表单
    expect(view.tag).toBeUndefined();
    expect(view.submenu?.items?.[0]).toMatchObject({ action: 'bind', key: 'cloud-data-perf', label: '云服务端数据性能优化' });
    expect(view.submenu?.items?.at(-1)).toMatchObject({ action: 'new', label: '＋ 新建 Thread…' });
    // 面板被「新建」动作打开时是计划侧栏的表单：没有验收清单，只有说明 + 字段 + 底部「创建并进入」
    expect(view.status).toMatchObject({ label: '新建' });
    expect(view.plan?.items).toEqual([]);
    expect(view.plan?.actions).toMatchObject([{ id: 'create', label: '创建并进入', tone: 'primary' }]);
    const fieldsSection = view.sections?.find((section) => section.fields?.length);
    expect(fieldsSection?.fields?.map((field) => field.key)).toEqual(['name', 'goal', 'paths', 'constraints']);
    // 运行路径是多值列表字段（每行一项），其余是单行输入框
    expect(fieldsSection?.fields?.find((field) => field.key === 'paths')).toMatchObject({ label: '运行路径', type: 'list' });
    expect(fieldsSection?.fields?.find((field) => field.key === 'goal')?.type ?? 'text').toBe('text');
    expect(view.sections?.some((section) => section.editor)).toBe(false);
    // 点「新建」本身只让宿主打开面板
    expect(await panel.handler.action({ action: 'new' })).toBeUndefined();
    const result = (await panel.handler.action({ action: 'bind', key: 'cloud-data-perf' })) as PluginPanelActionResult;
    expect(result.message).toContain('已进入 Thread');
    // 选已有 Thread 只绑定、不自动弹出右侧侧栏（新建才由宿主打开面板）
    expect(result.openPanel).toBe(false);
    expect(panel.binding()?.threadId).toBe('cloud-data-perf');
  });

  it('no threads: 二级菜单只有「新建」一项', async () => {
    const dir = home();
    const panel = panelFor(dir);
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    expect(view.submenu?.items).toEqual([{ action: 'new', label: '＋ 新建 Thread…' }]);
  });

  it('create: 保存新建表单会新建 Thread 并绑定；重名自动加后缀；名字无效给提示', async () => {
    const dir = home();
    seed(dir);
    const panel = panelFor(dir);
    const dialog = await panel.handler.action({
      action: 'create',
      values: {
        name: '桌面端启动优化',
        goal: '把冷启动压到 2s 内。',
        paths: 'apps/desktop/src/\npackages/mica-runtime/',
        constraints: 'bun run typecheck',
      },
    });
    expect((dialog as PluginPanelActionResult).message).toContain('已创建并进入 Thread：桌面端启动优化');
    const created = panel.binding()!;
    expect(created.threadId).toMatch(/^thread-\d{4}-\d{2}-\d{2}-\d{4}$/);
    const createdThread = loadThread(dir, created.threadId)!;
    expect(createdThread.name).toBe('桌面端启动优化');
    expect(createdThread.threadMd).toContain('## 目标\n把冷启动压到 2s 内。');
    expect(createdThread.threadMd).toContain('## 运行路径\n- apps/desktop/src/\n- packages/mica-runtime/');
    expect(createdThread.threadMd).toContain('## 约束与验证\nbun run typecheck');
    const meta = JSON.parse(readFileSync(join(dir, 'threads', created.threadId, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ version: 1, id: created.threadId, recordCount: 0 });

    // 换一个未绑定会话再创建同名：id 加 -2；只填名字也能建（其余小节落占位）
    const second = panelFor(dir);
    const again = (await second.handler.action({ action: 'create', values: { name: '桌面端启动优化' } })) as PluginPanelActionResult;
    expect(again.message).toContain('已创建并进入 Thread');
    expect(second.binding()!.threadId).toBe(`${created.threadId}-2`);
    expect(loadThread(dir, `${created.threadId}-2`)?.threadMd).toContain('## 约束与验证\n-');

    // 没写名字：提示失败且不绑定
    const broken = panelFor(dir);
    const failed = (await broken.handler.action({ action: 'create', values: { goal: '没有名字' } })) as PluginPanelActionResult;
    expect(failed.message).toContain('新建 Thread 失败');
    expect(failed.message).toContain('请填写名称');
    expect(broken.binding()).toBeUndefined();

    // 已绑定的会话不能再新建
    const locked = (await panel.handler.action({ action: 'create', values: { name: '另一个' } })) as PluginPanelActionResult;
    expect(locked.message).toContain('已固定');
    const lockedNew = (await panel.handler.action({ action: 'new' })) as PluginPanelActionResult;
    expect(lockedNew.message).toContain('已固定');
  });

  it('bound: 交接与可点记录优先，任务资料默认收起', async () => {
    const dir = home();
    seed(dir);
    const panel = panelFor(dir, makeBinding(loadThread(dir, 'cloud-data-perf')!));
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    expect(view.subtitle).toBe('共 3 条');
    expect(view.title).toBe('云服务端数据性能优化');
    expect(view.cards).toBeUndefined();
    expect(view.plan?.itemsTitle).toBe('最近记录');
    // 已绑定的侧栏不自动展开：选已有 Thread 后由标签开关，不弹抽屉
    expect(view.plan?.defaultOpen).toBe(false);
    expect(view.plan?.showProgress).toBe(false);
    expect(view.plan?.items).toHaveLength(3);
    expect(view.plan?.items?.[0]).toMatchObject({
      label: '落地两处优化：租约重试链限 10s、目录快照复用省 /running 往返；19 测试通过',
      detail: '2026-12-18 17:56',
      status: 'completed',
    });
    expect(view.plan?.items.every((item) => item.action === 'record')).toBe(true);
    const [handoff, ...rest] = view.sections || [];
    expect(handoff?.title).toBe('上次遗留');
    expect(handoff?.text).toContain('面板冷启动');
    expect(rest.map((section) => section.title)).toEqual(['目标', '运行路径', '约束与验证', '遗留事项', '资源']);
    expect(rest.every((section) => section.collapsed && !section.fields && section.markdown)).toBe(true);
    expect(rest[1]?.subtitle).toBe('6 项');
    expect(rest[1]?.markdown).toContain('主仓库：/Users/qironglin/Desktop/mica-code');
    expect(rest[3]?.subtitle).toBe('手动维护');
    expect(view.plan?.actions).toBeUndefined();
    // 「+」菜单二级菜单：回显固定的那一项（不可点），「新建」仍在、只是禁用；没有退出或切换到别的 Thread
    expect(view.submenu?.items).toEqual([
      { action: 'bind', key: 'cloud-data-perf', label: '云服务端数据性能优化', hint: '已固定', selected: true, disabled: true },
      { action: 'new', label: '＋ 新建 Thread…', hint: '本会话已固定', disabled: true },
    ]);
    // 输入框下方动作栏的小标签：角色选择器旁边显示当前 Thread 名
    expect(view.tag).toEqual({ label: '云服务端数据性能优化', title: 'Thread · 本会话已固定，不能更换；点击开/关侧栏' });
  });

  it('尚未跑过一轮时可以取消绑定：标签带 ×（tag.clear）、二级菜单给取消项，点了真解绑', async () => {
    const dir = home();
    seed(dir);
    const panel = panelFor(dir, makeBinding(loadThread(dir, 'cloud-data-perf')!), { clearable: true });
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    // 标签多一枚 ×：宿主点它执行 `clear` 的 `off` 动作取消绑定，而不是打开侧栏
    expect(view.tag).toEqual({
      label: '云服务端数据性能优化',
      title: 'Thread · 点击开/关侧栏；右上角 × 取消绑定（尚未开始运行）',
      clear: { action: 'off', label: '取消绑定「云服务端数据性能优化」' },
    });
    expect(view.submenu?.items).toEqual([
      { action: 'bind', key: 'cloud-data-perf', label: '云服务端数据性能优化', hint: '已绑定', selected: true, disabled: true },
      { action: 'off', label: '取消绑定「云服务端数据性能优化」' },
      { action: 'new', label: '＋ 新建 Thread…', hint: '先取消当前绑定', disabled: true },
    ]);
    const off = (await panel.handler.action({ action: 'off' })) as PluginPanelActionResult;
    expect(off.message).toContain('已取消绑定 Thread「云服务端数据性能优化」');
    expect(off.openPanel).toBe(false);
    expect(panel.binding()).toBeUndefined();
    // 解绑后标签消失、二级菜单回到可选列表，可以重新选别的 Thread
    const after = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    expect(after.tag).toBeUndefined();
    expect(after.submenu?.items?.[0]).toMatchObject({ action: 'bind', key: 'cloud-data-perf' });
  });

  it('record 按原路径打开选中的一条记录；已绑定的会话不能退出或换 Thread', async () => {
    const dir = home();
    seed(dir);
    seedThread(dir, 'other-thread', '另一个线程');
    const panel = panelFor(dir, makeBinding(loadThread(dir, 'cloud-data-perf')!));
    const dialog = (await panel.handler.action({ action: 'record', key: 'records/2026-12-18-1756-eqjqrh.md' })) as PluginPanelActionResult;
    expect(dialog.dialog?.title).toBe('2026-12-18 17:56');
    expect(dialog.dialog?.subtitle).toContain('20261218T095030Z-eqjqrh');
    expect(dialog.dialog?.markdown).toContain('断连时租约轮询');
    const off = (await panel.handler.action({ action: 'off' })) as PluginPanelActionResult;
    expect(off.message).toContain('固定');
    expect(panel.binding()?.threadId).toBe('cloud-data-perf');
    const other = (await panel.handler.action({ action: 'bind', key: 'other-thread' })) as PluginPanelActionResult;
    expect(other.message).toContain('不能更换');
    expect(panel.binding()?.threadId).toBe('cloud-data-perf');
    const again = (await panel.handler.action({ action: 'bind', key: 'cloud-data-perf' })) as PluginPanelActionResult;
    expect(again.message).toContain('已进入 Thread');
    expect(panel.binding()?.threadId).toBe('cloud-data-perf');
  });

  it('总数与最近五条分开，按文件名翻到更早记录，禁止打开无关路径', async () => {
    const dir = home();
    seed(dir);
    const id = 'cloud-data-perf';
    const panel = panelFor(dir, makeBinding(loadThread(dir, id)!));
    for (let i = 0; i < 6; i++) {
      appendRecord(dir, id, { summary: `进展 ${i}`, done: '完成测试', leftovers: '无' }, { now: new Date(2026, 11, 20) });
    }
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }));
    expect(view.subtitle).toBe('共 9 条');
    expect(view.plan?.items).toHaveLength(5);
    expect(view.sections?.[0]).toMatchObject({ title: '目标', collapsed: true });
    const open = (key?: string) => panel.handler.action({ action: 'record', key }) as Promise<PluginPanelActionResult>;
    const fifth = await open(view.plan!.items[4]!.key);
    const sixth = await open(fifth.dialog?.actions?.[0]?.key);
    expect(sixth.dialog?.markdown).toContain('完成测试');
    expect(sixth.dialog?.actions?.[1]?.key).toBe(view.plan!.items[4]!.key);
    expect(sixth.dialog?.actions?.[0]?.key).toBe('records/2026-12-18-1756-eqjqrh.md');
    expect((await open('records/missing.md')).message).toContain('缺失');
    for (const key of ['thread.md', 'records/../thread.md', 'records/meta.json', '/records/test.md']) {
      expect((await open(key)).message).toContain('无效');
    }
    expect(searchRecords(loadThread(dir, id)!, '完成测试').match(/records\//g)).toHaveLength(5);
  });

  it('空记录不伪造待办，隐藏未填写的字段', async () => {
    const panel = panelFor(home());
    await panel.handler.action({ action: 'create', values: { name: '空白任务' } });
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }));
    expect(view.plan?.items).toEqual([]);
    expect(view.sections).toEqual([{ title: '最近记录', text: '暂无记录。第一轮结束后会显示在这里。' }]);
  });

  it('surfaces a missing thread directory instead of throwing', async () => {
    const dir = home();
    seed(dir);
    const binding = makeBinding(loadThread(dir, 'cloud-data-perf')!);
    rmSync(join(dir, 'threads', 'cloud-data-perf'), { recursive: true, force: true });
    const panel = panelFor(dir, binding);
    const view = normalizePluginPanelView(await panel.handler.view({ role: 'default' }))!;
    expect(view.status?.tone).toBe('warn');
    expect(view.sections?.map((section) => section.title)).toContain('文件缺失');
    // 快照里仍有最近记录索引，侧栏照常显示
    expect(view.plan?.items).toHaveLength(3);
  });

  it('bound view 复用列表里的文档，不再为同一条 Thread 单独 load 一次', async () => {
    const dir = home();
    seed(dir);
    const threads = listThreads(dir);
    const binding = makeBinding(threads[0]!);
    const repo = {
      kind: 'cloud' as const,
      list: vi.fn(async () => threads),
      load: vi.fn(async () => undefined),
      appendRecord: vi.fn(),
      readPath: vi.fn(),
      create: vi.fn(),
    };
    const handler = createThreadPanel({
      repo: repo as never,
      currentBinding: () => binding,
      bind: async () => ({ ok: true as const, name: binding.name }),
    });
    const view = normalizePluginPanelView(await handler.view({ role: 'default' }))!;
    expect(repo.list).toHaveBeenCalledTimes(1);
    expect(repo.load).not.toHaveBeenCalled();
    expect(view.title).toBe('云服务端数据性能优化');
    expect(view.sections?.some((section) => section.title === '文件缺失')).toBe(false);
  });

  it('列表成功但没有这条 Thread 时按缺失显示，不额外 load；列表失败才回退按 id 读一次', async () => {
    const dir = home();
    seed(dir);
    const binding = makeBinding(loadThread(dir, 'cloud-data-perf')!);
    const missing = {
      kind: 'cloud' as const,
      list: vi.fn(async () => []),
      load: vi.fn(async () => loadThread(dir, 'cloud-data-perf')),
      appendRecord: vi.fn(),
      readPath: vi.fn(),
      create: vi.fn(),
    };
    const missingHandler = createThreadPanel({
      repo: missing as never,
      currentBinding: () => binding,
      bind: async () => ({ ok: true as const, name: binding.name }),
    });
    const missingView = normalizePluginPanelView(await missingHandler.view({ role: 'default' }))!;
    expect(missing.load).not.toHaveBeenCalled();
    expect(missingView.sections?.map((section) => section.title)).toContain('文件缺失');

    const failing = {
      kind: 'cloud' as const,
      list: vi.fn(async () => {
        throw new Error('list failed');
      }),
      load: vi.fn(async () => threadsFixture(dir)),
      appendRecord: vi.fn(),
      readPath: vi.fn(),
      create: vi.fn(),
    };
    const failingHandler = createThreadPanel({
      repo: failing as never,
      currentBinding: () => binding,
      bind: async () => ({ ok: true as const, name: binding.name }),
    });
    const failingView = normalizePluginPanelView(await failingHandler.view({ role: 'default' }))!;
    expect(failing.load).toHaveBeenCalledTimes(1);
    expect(failingView.sections?.some((section) => section.title === '文件缺失')).toBe(false);
  });
});

function threadsFixture(dir: string) {
  return listThreads(dir)[0];
}


describe('thread plugin setup', () => {
  it('CLI 命令 /thread 绑定并锁定；收尾时模型没写就自动兜底记一条', async () => {
    const dir = home();
    seed(dir);
    // 本地仓库：把 MICA_HOME 指到临时目录并清掉 Session Service 环境变量，避免读到真实配置。
    const envBefore = {
      MICA_HOME: process.env.MICA_HOME,
      MICA_SESSION_SERVICE_URL: process.env.MICA_SESSION_SERVICE_URL,
    };
    process.env.MICA_HOME = dir;
    delete process.env.MICA_SESSION_SERVICE_URL;
    const owner = {};
    const saved = new Map<object, unknown>();
    const hooks = new Map<string, (event: Record<string, unknown>) => unknown>();
    const tools = new Map<string, { execute: (input: Record<string, unknown>, callbacks?: unknown) => Promise<string> }>();
    const toolOptions = new Map<string, { available?: (owner?: unknown) => boolean }>();
    const commands = new Map<
      string,
      { handler: (command: unknown, args: string) => Promise<unknown> }
    >();
    const submitted: { text: string; options: Record<string, unknown> }[] = [];
    const shown: string[] = [];
    const messages = [{ role: 'assistant', content: '这一轮的最后答复' }];
    const ctx = {
      pluginId: 'thread',
      paths: { home: dir, config: dir, plugins: join(dir, 'plugins') },
      skills: { register: () => ({ skipped: [], dispose: vi.fn() }) },
      sessionState: {
        get: (who?: unknown) => saved.get((who as object) ?? owner),
        set: (value: unknown, who?: unknown) => saved.set((who as object) ?? owner, value),
        clear: (who?: unknown) => saved.delete((who as object) ?? owner),
      },
      session: {
        captureOwner: () => owner,
        describe: () => ({ id: '20261219T011500Z-abc123' }),
        messages: () => messages,
      },
      tools: {
        register: (
          tool: { name: string },
          options: { available?: (owner?: unknown) => boolean } = {},
        ) => {
          tools.set(tool.name, tool as never);
          toolOptions.set(tool.name, options);
          return { dispose: () => {} };
        },
      },
      commands: {
        register: (definition: { name: string; handler: (command: unknown, args: string) => Promise<unknown> }) => {
          commands.set(definition.name, definition);
          return { dispose: () => {} };
        },
      },
      runtime: {
        submit: async (text: string, options: Record<string, unknown>) => {
          submitted.push({ text, options });
          return { ok: true };
        },
      },
      hooks: {
        on: (name: string, handler: (event: Record<string, unknown>) => unknown) => {
          hooks.set(name, handler);
          return { dispose: () => {} };
        },
      },
      prompt: { section: () => ({ dispose: () => {} }) },
      ui: { showMessage: (message: string) => shown.push(message) },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      onDispose: () => {},
    } as never;
    setup(ctx);

    // 未绑定 Thread 时两个工具都不该注入（会话条件为 false）。
    expect(toolOptions.get('thread_read')?.available?.(owner)).toBe(false);
    expect(toolOptions.get('thread_record_write')?.available?.(owner)).toBe(false);
    expect(toolOptions.get('thread_create')?.available?.(owner)).toBe(true);

    // turn:before 只做快照保鲜，不再拦截 `/thread ...` 文本（模式只从「+」菜单选，CLI 走 /thread 命令）
    expect(hooks.has('turn:before')).toBe(true);
    const handler = commands.get('thread')!.handler;
    const before = hooks.get('turn:before')!;
    const after = hooks.get('turn:after')!;

    // 1) /thread list 回一句列表
    await handler({}, 'list');
    expect(shown.at(-1)).toContain('云服务端数据性能优化（cloud-data-perf）');

    // 2) /thread <名字> 绑定并锁定（不提交模型）
    await handler({}, '云服务端数据性能优化');
    expect(shown.at(-1)).toContain('已进入 Thread：云服务端数据性能优化');
    expect(restoreBinding(saved.get(owner))?.threadId).toBe('cloud-data-perf');
    expect(submitted).toHaveLength(0);
    // 绑定之后才注入这两个工具（只对本会话生效）。
    expect(toolOptions.get('thread_read')?.available?.(owner)).toBe(true);
    expect(toolOptions.get('thread_record_write')?.available?.(owner)).toBe(true);
    expect(toolOptions.get('thread_create')?.available?.(owner)).toBe(false);

    // 2b) 绑定后本会话固定：/thread off 与换成别的 Thread 都只回拒绝，绑定不变
    seedThread(dir, 'other-thread', '另一个线程');
    await handler({}, 'off');
    expect(shown.at(-1)).toContain('不能退出或更换');
    expect(restoreBinding(saved.get(owner))?.threadId).toBe('cloud-data-perf');
    await handler({}, '另一个线程');
    expect(shown.at(-1)).toContain('不能更换');
    expect(restoreBinding(saved.get(owner))?.threadId).toBe('cloud-data-perf');
    expect(submitted).toHaveLength(0);

    // 2c) 同一个 Thread 带要求：作为普通一轮提交（displayText 保留命令原文）
    await handler({}, '云服务端数据性能优化 修一下列表滚动');
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({
      text: '修一下列表滚动',
      options: { source: 'command', displayText: '/thread 云服务端数据性能优化 修一下列表滚动' },
    });

    // 3) 绑定后的普通一轮：模型没写记录 → 兜底写一条
    await after({ owner, outcome: 'completed', input: { text: '修一下列表滚动' } });
    const fallback = loadThread(dir, 'cloud-data-perf')!.recent[0]!;
    expect(fallback.summary).toContain('自动记录：这一轮的最后答复');
    expect(readThreadPath(dir, 'cloud-data-perf', fallback.file)).toContain('这一轮的最后答复');

    // 4) 模型调用 thread_record_write 后，本轮不再兜底
    const count = loadThread(dir, 'cloud-data-perf')!.recent.length;
    await tools.get('thread_record_write')!.execute(
      { summary: '模型写的记录', done: '做了事', evidence: '有证据' },
      { context: owner },
    );
    await after({ owner, outcome: 'completed', input: { text: '修一下列表滚动' } });
    const thread = loadThread(dir, 'cloud-data-perf')!;
    expect(thread.recent).toHaveLength(count + 1);
    expect(thread.recent[0]!.summary).toBe('模型写的记录');

    // 5) 快照保鲜：thread.md 最近更新不到 1 小时 → 不动快照（绑定那一刻那份，不含刚写的记录）
    const bound = restoreBinding(saved.get(owner))!;
    expect(bound.snapshot).not.toContain('模型写的记录');
    expect(Date.now() - Date.parse(loadThread(dir, 'cloud-data-perf')!.meta.updatedAt)).toBeLessThan(
      SNAPSHOT_REFRESH_MS,
    );
    // binding 里记着刚刚见过的 updatedAt：这一轮不必再去读一次 Thread 文档。
    const loadSpy = vi.spyOn(LocalThreadRepository.prototype, 'load');
    await before({ owner });
    expect(loadSpy).not.toHaveBeenCalled();
    loadSpy.mockRestore();
    expect(restoreBinding(saved.get(owner))!.snapshot).toBe(bound.snapshot);

    // 6) 超过 1 小时没更新 → 用最新 thread.md 替换快照（boundAt 不变），下一轮提示词带新内容
    const metaPath = join(dir, 'threads', 'cloud-data-perf', 'meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.updatedAt = new Date(Date.now() - SNAPSHOT_REFRESH_MS - 60_000).toISOString();
    writeFileSync(metaPath, JSON.stringify(meta));
    // 真实时间里是 binding 记着的更新时间一起过期；这里把 updatedAt 拨回一小时前，同步把
    // binding 里那份「上次看到的 updatedAt」也拨旧，模拟时间流逝。
    const beforeStale = restoreBinding(saved.get(owner))!;
    saved.set(owner, { ...beforeStale, threadUpdatedAt: meta.updatedAt });
    await before({ owner });
    const refreshed = restoreBinding(saved.get(owner))!;
    expect(refreshed.snapshot).toContain('模型写的记录');
    expect(refreshed.snapshotHash).not.toBe(bound.snapshotHash);
    expect(refreshed.boundAt).toBe(bound.boundAt);
    expect(renderThreadPrompt(refreshed)).toContain('模型写的记录');

    messages.push({ role: 'user', content: '新的请求' });
    await after({ owner, outcome: 'aborted', input: { text: '新的请求' } });
    const interrupted = loadThread(dir, 'cloud-data-perf')!.recent[0]!;
    expect(interrupted.summary).toContain('本轮中断');
    expect(readThreadPath(dir, 'cloud-data-perf', interrupted.file)).not.toContain('这一轮的最后答复');

    if (envBefore.MICA_HOME === undefined) delete process.env.MICA_HOME;
    else process.env.MICA_HOME = envBefore.MICA_HOME;
    if (envBefore.MICA_SESSION_SERVICE_URL !== undefined)
      process.env.MICA_SESSION_SERVICE_URL = envBefore.MICA_SESSION_SERVICE_URL;
  });

  it('尚未跑过一轮时 /thread off 可以取消绑定（会话里还没有任何消息）', async () => {
    const dir = home();
    seed(dir);
    const envBefore = {
      MICA_HOME: process.env.MICA_HOME,
      MICA_SESSION_SERVICE_URL: process.env.MICA_SESSION_SERVICE_URL,
    };
    process.env.MICA_HOME = dir;
    delete process.env.MICA_SESSION_SERVICE_URL;
    try {
      const owner = {};
      const saved = new Map<object, unknown>();
      const commands = new Map<
        string,
        { handler: (command: unknown, args: string) => Promise<unknown> }
      >();
      const shown: string[] = [];
      const ctx = {
        pluginId: 'thread',
        paths: { home: dir, config: dir, plugins: join(dir, 'plugins') },
        skills: { register: () => ({ skipped: [], dispose: vi.fn() }) },
        sessionState: {
          get: (who?: unknown) => saved.get((who as object) ?? owner),
          set: (value: unknown, who?: unknown) => saved.set((who as object) ?? owner, value),
          clear: (who?: unknown) => saved.delete((who as object) ?? owner),
        },
        session: {
          captureOwner: () => owner,
          describe: () => ({ id: '20261219T011500Z-abc123' }),
          // 这条会话还没跑过一轮：没有任何已提交的消息。
          messages: () => [],
        },
        tools: { register: () => ({ dispose: () => {} }) },
        commands: {
          register: (definition: { name: string; handler: (command: unknown, args: string) => Promise<unknown> }) => {
            commands.set(definition.name, definition);
            return { dispose: () => {} };
          },
        },
        hooks: { on: () => ({ dispose: () => {} }) },
        prompt: { section: () => ({ dispose: () => {} }) },
        ui: { showMessage: (message: string) => shown.push(message) },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        onDispose: () => {},
      } as never;
      setup(ctx);
      const handler = commands.get('thread')!.handler;

      await handler({}, '云服务端数据性能优化');
      expect(shown.at(-1)).toContain('已进入 Thread：云服务端数据性能优化');
      expect(restoreBinding(saved.get(owner))?.threadId).toBe('cloud-data-perf');

      await handler({}, 'off');
      expect(shown.at(-1)).toContain('已取消绑定 Thread「云服务端数据性能优化」');
      expect(restoreBinding(saved.get(owner))).toBeUndefined();
    } finally {
      if (envBefore.MICA_HOME === undefined) delete process.env.MICA_HOME;
      else process.env.MICA_HOME = envBefore.MICA_HOME;
      if (envBefore.MICA_SESSION_SERVICE_URL === undefined) delete process.env.MICA_SESSION_SERVICE_URL;
      else process.env.MICA_SESSION_SERVICE_URL = envBefore.MICA_SESSION_SERVICE_URL;
    }
  });
});
