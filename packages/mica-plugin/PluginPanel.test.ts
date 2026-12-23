import { describe, expect, it } from 'vitest';
import {
  MAX_EDITOR_TEXT,
  PluginPanelRegistry,
  normalizePluginPanelAction,
  normalizePluginPanelActionResult,
  normalizePluginPanelView,
} from './PluginPanel.js';

describe('normalizePluginPanelView', () => {
  it('normalizes compact cards and preserves guarded action keys', () => {
    const card = {
      id: 'delivery',
      title: ' 已交付 ',
      summary: ' 三项完成 ',
      detail: '第一行\n第二行',
      tone: 'ok',
      revision: 'v2',
      impressionAction: 'seen',
      actions: [{ id: 'open', label: '查看', key: 'delivery:v2', tone: 'primary' }],
    };
    expect(normalizePluginPanelView({ cards: [card] }).cards).toEqual([
      {
        ...card,
        title: '已交付',
        summary: '三项完成',
      },
    ]);
  });

  it('bounds card count, copy and actions without inventing identifiers', () => {
    const card = {
      id: 'one',
      title: 't'.repeat(100),
      summary: 's'.repeat(300),
      detail: 'd'.repeat(800),
      revision: 'v1',
      actions: Array.from({ length: 5 }, (_, index) => ({
        id: `a${index}`,
        label: 'l'.repeat(50),
        key: `v1:${index}`,
      })),
    };
    const cards = normalizePluginPanelView({
      cards: [card, { ...card, id: 'two' }, { ...card, id: 'three' }, { ...card, id: 'four' }],
    }).cards!;
    expect(cards.map((entry) => entry.id)).toEqual(['one', 'two', 'three']);
    expect(cards[0].title).toHaveLength(80);
    expect(cards[0].summary).toHaveLength(240);
    expect(cards[0].detail).toHaveLength(600);
    expect(cards[0].actions).toHaveLength(3);
    expect(cards[0].actions?.[0].label).toHaveLength(32);
    expect(cards[0].actions?.[0].key).toBe('v1:0');
  });

  it('drops missing, duplicate and overlong card identities and revisions', () => {
    const valid = { id: 'one', title: 'One', revision: 'v1' };
    expect(normalizePluginPanelView({ cards: [valid, { ...valid, title: 'duplicate' }, null] }).cards).toEqual([valid]);
    for (const malformed of [
      null,
      [],
      {},
      { ...valid, id: '' },
      { ...valid, title: '' },
      { ...valid, revision: undefined },
      { ...valid, revision: 1 },
      { ...valid, revision: 'x'.repeat(201) },
      { ...valid, id: 'x'.repeat(65) },
    ]) {
      expect(normalizePluginPanelView({ cards: [malformed] }).cards).toBeUndefined();
    }
    expect(normalizePluginPanelView({ cards: {} }).cards).toBeUndefined();
    expect(normalizePluginPanelView({ cards: [] }).cards).toBeUndefined();
  });

  it('drops invalid action targets instead of truncating a guard or running without it', () => {
    const base = { id: 'one', title: 'One', revision: 'v1' };
    const cards = normalizePluginPanelView({
      cards: [
        {
          ...base,
          tone: 'pink',
          impressionAction: 'x'.repeat(65),
          actions: [
            { id: 'bad-key', label: 'Wrong', key: 'x'.repeat(201) },
            { id: 'open', label: 'Open', tone: 'pink' },
            { id: 'open', label: 'Duplicate', key: 'v1' },
          ],
        },
      ],
    }).cards;
    expect(cards).toEqual([{ ...base, actions: [{ id: 'open', label: 'Open' }] }]);
    for (const key of ['', null, 2, {}]) {
      expect(
        normalizePluginPanelView({ cards: [{ ...base, actions: [{ id: 'open', label: 'Open', key }] }] }).cards?.[0]
          .actions,
      ).toBeUndefined();
    }
  });

  it('normalizes a Todo-style plan dock with bounded items and actions', () => {
    const plan = normalizePluginPanelView({
      plan: {
        title: ' Thread ',
        status: ' 已暂停 ',
        tone: 'warn',
        defaultOpen: false,
        items: [
          { key: 'a', label: '  第一项  ', detail: ' 证据 ', status: 'completed' },
          { label: '第二项', status: 'pink' },
          { label: { bad: true } },
        ],
        actions: [{ id: 'pause.run1', label: '暂停', tone: 'primary' }],
      },
    }).plan!;
    expect(plan).toEqual({
      title: 'Thread',
      status: '已暂停',
      tone: 'warn',
      defaultOpen: false,
      items: [
        { key: 'a', label: '第一项', detail: '证据', status: 'completed' },
        { key: '1:第二项', label: '第二项', status: 'pending' },
      ],
      actions: [{ id: 'pause.run1', label: '暂停', tone: 'primary' }],
    });
    expect(normalizePluginPanelView({ plan: { title: 'Thread', items: [] } }).plan).toEqual({ title: 'Thread', items: [] });
    expect(normalizePluginPanelView({ plan: { title: '', items: [{ label: 'x' }] } }).plan).toBeUndefined();
  });

  it('supports a plain plan list (custom heading, no progress) and action keys', () => {
    const plan = normalizePluginPanelView({
      plan: {
        title: 'Thread',
        itemsTitle: ' 最近做了些什么 ',
        showProgress: false,
        items: [{ key: 'records/a.md', label: '一次运行', detail: '2026-12-18 17:56', status: 'completed', action: ' open ' }],
        actions: [{ id: 'bind', key: 'cloud-data-perf', label: '使用', tone: 'primary' }],
      },
    }).plan!;
    expect(plan.itemsTitle).toBe('最近做了些什么');
    expect(plan.items[0]).toMatchObject({ key: 'records/a.md', action: 'open' });
    expect(plan.showProgress).toBe(false);
    expect(plan.actions?.[0]).toEqual({ id: 'bind', key: 'cloud-data-perf', label: '使用', tone: 'primary' });
    // 缺省仍是「验收进度」+ 进度条（计划清单的缺省形态）
    const defaultPlan = normalizePluginPanelView({
      plan: { title: 'Thread', items: [{ label: '一项', status: 'completed', action: 'open' }] },
    }).plan!;
    expect(defaultPlan.itemsTitle).toBeUndefined();
    expect(defaultPlan.items[0]?.action).toBeUndefined();
    expect(defaultPlan.showProgress).toBeUndefined();
  });

  it('normalizes the composer submenu items (action/key/selected/disabled)', () => {
    const submenu = normalizePluginPanelView({
      submenu: {
        items: [
          { action: 'bind', key: 'a', label: ' 第一个 ', hint: ' 任务 ', selected: true },
          { action: 'off', label: '退出', tone: 'danger' },
          { action: '', label: '没有动作' },
          { action: 'x', label: { bad: true } },
        ],
      },
    }).submenu!;
    expect(submenu).toEqual({
      items: [
        { action: 'bind', key: 'a', label: '第一个', hint: '任务', selected: true },
        { action: 'off', label: '退出', tone: 'danger' },
      ],
    });
    expect(normalizePluginPanelView({ submenu: { note: ' 还没有 Thread ' } }).submenu).toEqual({ note: '还没有 Thread' });
    expect(normalizePluginPanelView({ submenu: { items: [], note: '' } }).submenu).toBeUndefined();
  });

  it('normalizes a composer tag (label/title/icon) for the action bar', () => {
    expect(
      normalizePluginPanelView({
        tag: { label: ' 云服务端数据性能优化 ', icon: 'layers', title: ' 已固定 ' },
      }).tag,
    ).toEqual({ label: '云服务端数据性能优化', title: '已固定' });
    expect(normalizePluginPanelView({ tag: { label: 'x', icon: 'play' } }).tag).toEqual({
      label: 'x',
      icon: 'play',
    });
    expect(normalizePluginPanelView({ tag: { label: '   ' } }).tag).toBeUndefined();
    expect(normalizePluginPanelView({ tag: { label: { bad: true } } }).tag).toBeUndefined();
    // `clear` 是标签右上角 × 的动作：结构完整的留下来，缺 action 的整枚丢掉（没有 ×）。
    expect(
      normalizePluginPanelView({
        tag: { label: '某 Thread', clear: { action: ' off ', key: ' k ', label: ' 取消绑定 ' } },
      }).tag,
    ).toEqual({ label: '某 Thread', clear: { action: 'off', key: 'k', label: '取消绑定' } });
    expect(normalizePluginPanelView({ tag: { label: 'x', clear: { label: '取消' } } }).tag).toEqual({
      label: 'x',
    });
    expect(normalizePluginPanelView({ tag: { label: 'x', clear: 'off' } }).tag).toEqual({ label: 'x' });
  });

  it('keeps rows, items, fields and actions', () => {
    const view = normalizePluginPanelView({
      title: '需求开发',
      subtitle: '角色：需求开发',
      status: { label: '轮询中', tone: 'ok' },
      sections: [
        {
          title: '频道',
          rows: [{ label: '上次检查', value: '2026-10-01 10:00:00' }],
          items: [{ key: 'group:A', label: '群 A', value: '群 · 未读', actions: [{ id: 'remove', label: '删除' }] }],
          fields: [{ key: 'target', label: '群名', type: 'number', value: '5' }],
          actions: [{ id: 'add', label: '添加', tone: 'primary' }],
        },
      ],
    });
    expect(view.title).toBe('需求开发');
    expect(view.status).toEqual({ label: '轮询中', tone: 'ok' });
    expect(view.sections?.[0].items?.[0].actions?.[0].id).toBe('remove');
    expect(view.sections?.[0].fields?.[0].type).toBe('number');
    expect(view.sections?.[0].actions?.[0].tone).toBe('primary');
  });

  it('keeps disabled template fields with long values and drops unlabeled editable ones', () => {
    const view = normalizePluginPanelView({
      sections: [
        {
          title: '基本信息',
          fields: [
            { key: 'name', label: '名字', value: '云服务端数据性能优化', disabled: true },
            { key: 'body', value: 'x'.repeat(3000), disabled: true },
            { key: 'unlabeled', value: 'x' },
          ],
        },
      ],
    });
    const fields = view.sections?.[0].fields ?? [];
    expect(fields.map((field) => field.key)).toEqual(['name', 'body']);
    expect(fields[0]).toMatchObject({ disabled: true, label: '名字', value: '云服务端数据性能优化' });
    // 无标签的只读字段（分区标题已经说明内容）保留，值按模板字段的上限放宽到 4000 字
    expect(fields[1]).toMatchObject({ disabled: true, label: '', value: 'x'.repeat(3000) });
    // 可编辑字段仍然是 200 字上限
    const editable = normalizePluginPanelView({
      sections: [{ title: 't', fields: [{ key: 'k', label: 'l', value: 'y'.repeat(300) }] }],
    });
    expect(editable.sections?.[0].fields?.[0]?.value).toHaveLength(200);
    expect(editable.sections?.[0].fields?.[0]?.disabled).toBeUndefined();
    // 多值列表字段（`type: 'list'`）保留类型与整串换行分隔值
    const listView = normalizePluginPanelView({
      sections: [{ title: 't', fields: [{ key: 'paths', label: '运行路径', type: 'list', value: 'a\nb' }] }],
    });
    expect(listView.sections?.[0].fields?.[0]).toMatchObject({ type: 'list', label: '运行路径', value: 'a\nb' });
  });

  it('keeps a table: columns, text cells, check cells and row actions', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      sections: [
        {
          title: '服务器',
          table: {
            columns: [
              { key: 'name', label: '名称' },
              { key: 'address', label: '地址', grow: true },
              { key: 'actions', label: '操作', actions: true },
              { key: 'session', label: '添加到会话' },
            ],
            rows: [
              {
                key: 'test',
                cells: {
                  name: { text: 'test', tone: 'accent' },
                  address: { text: 'root@10.0.0.1:22' },
                  session: { check: { checked: true, action: 'toggle-session' } },
                },
                actions: [{ id: 'edit', label: '编辑' }],
              },
            ],
          },
        },
      ],
    });
    const table = view.sections?.[0].table;
    expect(table?.columns.map((column) => column.key)).toEqual(['name', 'address', 'actions', 'session']);
    expect(table?.columns[1].grow).toBe(true);
    expect(table?.columns[2].actions).toBe(true);
    expect(table?.rows[0].cells.session?.check).toEqual({ checked: true, action: 'toggle-session' });
    expect(table?.rows[0].actions?.[0].id).toBe('edit');
  });

  it('keeps a cell’s second line (address, path) next to its main text', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      sections: [
        {
          title: '服务器',
          table: {
            columns: [{ key: 'server', label: '服务器', grow: true }],
            rows: [{ key: 'test', cells: { server: { text: 'test', sub: 'root@10.0.0.1:22' } } }],
          },
        },
      ],
    });
    expect(view.sections?.[0].table?.rows[0].cells.server).toEqual({
      text: 'test',
      sub: 'root@10.0.0.1:22',
    });
  });

  it('drops a table that cannot be rendered, and unknown columns', () => {
    // 只有列没有行：画出来是个空表头，插件该用 empty 说话。
    const empty = normalizePluginPanelView({
      title: 'x',
      sections: [{ title: 't', empty: '还没有', table: { columns: [{ key: 'a', label: 'A' }], rows: [] } }],
    });
    expect(empty.sections?.[0].table).toBeUndefined();
    expect(empty.sections?.[0].empty).toBe('还没有');

    // 没声明的列不认；一个格子都没有的行整行丢掉。
    const partial = normalizePluginPanelView({
      title: 'x',
      sections: [
        {
          title: 't',
          table: {
            columns: [{ key: 'a', label: 'A' }],
            rows: [
              { key: 'r1', cells: { a: { text: 'hello' }, ghost: { text: '看不见' } } },
              { key: 'r2', cells: { ghost: { text: '整行都看不见' } } },
            ],
          },
        },
      ],
    });
    expect(partial.sections?.[0].table?.rows.map((row) => row.key)).toEqual(['r1']);
    expect(partial.sections?.[0].table?.rows[0].cells).toEqual({ a: { text: 'hello' } });

    // 勾选框没有动作 = 点不动的复选框，当成空格子。
    const noAction = normalizePluginPanelView({
      title: 'x',
      sections: [
        {
          title: 't',
          table: {
            columns: [{ key: 'c', label: 'C' }],
            rows: [{ key: 'r', cells: { c: { check: { checked: true } } } }],
          },
        },
      ],
    });
    expect(noAction.sections?.[0].table).toBeUndefined();
  });

  it('keeps the section a status bar points at', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      statusBar: { label: 'prod', tone: 'ok', detail: '已连接', section: '服务器' },
    });
    expect(view.statusBar).toEqual({ label: 'prod', tone: 'ok', detail: '已连接', section: '服务器' });
  });

  it('normalizes shortcut previews only when they have a title and content', () => {
    const view = normalizePluginPanelView({
      shortcuts: [
        {
          id: 'open',
          label: '打开',
          action: 'run',
          preview: {
            title: '结果',
            text: '摘要',
            markdown: '# 被 Markdown 优先',
            note: '说明',
            actions: [{ id: 'run', key: 'open:v1', label: '打开' }],
          },
        },
        { id: 'empty', label: '空', action: 'run', preview: { title: '只有标题' } },
        { id: 'no-title', label: '无标题', action: 'run', preview: { text: '摘要' } },
      ],
    });
    expect(view.shortcuts).toEqual([
      {
        id: 'open',
        label: '打开',
        action: 'run',
        preview: {
          title: '结果',
          markdown: '# 被 Markdown 优先',
          note: '说明',
          actions: [{ id: 'run', key: 'open:v1', label: '打开' }],
        },
      },
      { id: 'empty', label: '空', action: 'run' },
      { id: 'no-title', label: '无标题', action: 'run' },
    ]);
  });

  it('keeps long shortcut addresses intact without raising the limit for plain notes', () => {
    const note = (value: string) => normalizePluginPanelView({
      shortcuts: [{ id: 'link', label: '预览', action: 'open', preview: { title: '预览', note: value } }],
    }).shortcuts?.[0]?.preview?.note;
    const url = `https://example.org/report?filter=${'x'.repeat(650)}`;
    expect(note(url)).toBe(url);
    expect(note('x'.repeat(650))).toHaveLength(400);
    expect(note(url.repeat(4))).toHaveLength(2000);
  });

  it('accepts a password field and drops unknown field types', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      sections: [
        {
          title: '添加服务器',
          fields: [
            { key: 'password', label: '口令', type: 'password', value: '' },
            { key: 'alias', label: '别名', type: 'text', value: 'test' },
            { key: 'weird', label: '未知', type: 'secret', value: 'x' },
          ],
        },
      ],
    });
    expect(view.sections?.[0].fields?.map((field) => field.type ?? 'text')).toEqual(['password', 'text', 'text']);
  });

  it('keeps select options and switch fields, trimming what it cannot render', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      sections: [
        {
          title: '连接设置',
          fields: [
            {
              key: 'auth',
              label: '认证方式',
              type: 'select',
              value: 'password',
              options: [
                { value: 'password', label: '密码连接' },
                { value: 'key', label: 'SSH 私钥连接' },
                { value: '', label: '空值会被丢掉' },
                { value: 'extra', label: 'x'.repeat(200) },
              ],
            },
            { key: 'enabled', label: '让模型使用', type: 'switch', value: 'true' },
            { key: 'broken', label: '没有选项的 select', type: 'select' },
          ],
        },
      ],
    });
    const fields = view.sections?.[0].fields ?? [];
    expect(fields[0]).toMatchObject({ type: 'select', value: 'password' });
    expect(fields[0].options?.map((option) => option.value)).toEqual(['password', 'key', 'extra']);
    expect(fields[0].options?.[2].label.length).toBeLessThanOrEqual(60);
    expect(fields[1]).toMatchObject({ type: 'switch', value: 'true' });
    // 没有选项的 select 渲染出来是个点不动的下拉，退回普通文本框。
    expect(fields[2].type).toBe('text');
  });

  it('keeps an inline submit button on a field, drops it where it cannot work', () => {
    const view = normalizePluginPanelView({
      title: '需求开发',
      sections: [
        {
          title: '频道',
          fields: [
            { key: 'target', label: '群名', action: { id: 'channel.add', label: '添加', icon: 'add' } },
            {
              key: 'auth',
              label: '认证方式',
              type: 'select',
              options: [{ value: 'p', label: '密码' }],
              action: { id: 'pick', label: '选' },
            },
            { key: 'enabled', label: '启用', type: 'switch', action: { id: 'toggle', label: '开' } },
            { key: 'plain', label: '没有动作' },
          ],
        },
      ],
    });
    const fields = view.sections?.[0].fields ?? [];
    expect(fields[0].action).toEqual({ id: 'channel.add', label: '添加', icon: 'add' });
    // 选项条与开关自己就是「改完即生效」：再挂一个提交按钮，同一个动作就有了两条路径
    expect(fields[1].action).toBeUndefined();
    expect(fields[2].action).toBeUndefined();
    expect(fields[3].action).toBeUndefined();
  });

  it('keeps icon-only buttons and drops icon names it cannot draw', () => {
    const view = normalizePluginPanelView({
      title: '需求开发',
      sections: [
        {
          title: '频道',
          table: {
            columns: [{ key: 'name', label: '频道' }],
            rows: [
              {
                key: 'a',
                cells: { name: { text: '群 A' } },
                actions: [
                  { id: 'remove', label: '移除频道', icon: 'trash', tone: 'danger' },
                  { id: 'magic', label: '魔法', icon: 'sparkles' },
                ],
              },
            ],
          },
        },
      ],
    });
    const actions = view.sections?.[0].table?.rows[0].actions ?? [];
    expect(actions[0]).toMatchObject({ icon: 'trash', tone: 'danger' });
    // 认不出的名字当没写：宿主退回文字按钮，而不是画一个空图标格
    expect(actions[1].icon).toBeUndefined();
    expect(actions[1].label).toBe('魔法');
  });

  it('keeps an in-place editor with the very text that will be written back', () => {
    const text = '\n# 身份\n\n  缩进也要留着\n';
    const view = normalizePluginPanelView({
      title: '需求开发',
      sections: [{ title: '角色描述', editor: { action: 'role.save', value: text, editLabel: '编辑角色描述' } }],
    });
    const editor = view.sections?.[0].editor;
    // 原样保留：trim 掉首尾空白、超长补个省略号，写回磁盘就是一次静默的内容改动
    expect(editor?.value).toBe(text);
    expect(editor?.action).toBe('role.save');
    expect(editor?.editLabel).toBe('编辑角色描述');

    const tooLong = normalizePluginPanelView({
      title: 'x',
      sections: [{ title: 'a', editor: { action: 'role.save', value: 'x'.repeat(MAX_EDITOR_TEXT + 100) } }],
    });
    expect(tooLong.sections?.[0].editor?.readOnly).toBe(true);
    expect(tooLong.sections?.[0].editor?.value).toMatch(/超过.*字符.*文件编辑器/);
    expect(
      normalizePluginPanelView({
        sections: [
          {
            editor: {
              action: 'save',
              value: 'x'.repeat(MAX_EDITOR_TEXT),
            },
          },
        ],
      }).sections?.[0].editor?.value,
    ).toHaveLength(MAX_EDITOR_TEXT);

    // 空正文是合法的：新建一个还没写内容的文件时，编辑器就是一张白纸。
    const empty = normalizePluginPanelView({
      title: 'x',
      sections: [{ title: 'a', editor: { action: 's', value: '' } }],
    });
    expect(empty.sections?.[0].editor).toMatchObject({ action: 's', value: '' });
    // 缺动作就是「改完没处交」：当没声明。
    const headless = normalizePluginPanelView({ title: 'x', sections: [{ title: 'a', editor: { value: '正文' } }] });
    expect(headless.sections?.[0].editor).toBeUndefined();
  });

  it('drops duplicate row / action keys instead of drawing two nodes with the same key', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      sections: [
        {
          title: 'a',
          items: [
            { key: 'same', label: '第一条' },
            { key: 'same', label: '第二条' },
          ],
          fields: [
            { key: 'host', label: '地址' },
            { key: 'host', label: '另一个地址' },
          ],
          actions: [
            { id: 'save', label: '保存' },
            { id: 'save', label: '再保存' },
          ],
          table: {
            columns: [
              { key: 'name', label: '名字' },
              { key: 'name', label: '重复列' },
            ],
            rows: [
              { key: 'r1', cells: { name: { text: 'A' } } },
              { key: 'r1', cells: { name: { text: 'B' } } },
            ],
          },
        },
      ],
    });
    const section = view.sections?.[0];
    expect(section?.items?.map((item) => item.label)).toEqual(['第一条']);
    expect(section?.fields?.map((field) => field.label)).toEqual(['地址']);
    expect(section?.actions?.map((action) => action.label)).toEqual(['保存']);
    expect(section?.table?.columns.map((column) => column.label)).toEqual(['名字']);
    expect(section?.table?.rows.map((row) => row.cells.name?.text)).toEqual(['A']);
  });

  it('keeps a status line with a bounded label and tone', () => {
    const view = normalizePluginPanelView({
      title: 'ssh',
      statusBar: { label: 'SSH 已启用', detail: 'test, prod', tone: 'ok' },
    });
    expect(view.statusBar).toEqual({ label: 'SSH 已启用', detail: 'test, prod', tone: 'ok' });

    const noLabel = normalizePluginPanelView({ title: 'x', statusBar: { detail: 'only detail' } });
    expect(noLabel.statusBar).toBeUndefined();

    const badTone = normalizePluginPanelView({ title: 'x', statusBar: { label: 'ok', tone: 'purple' } });
    expect(badTone.statusBar?.tone).toBeUndefined();
  });

  it('keeps the auto-commit action only when the section has fields', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      sections: [
        { title: '设置', fields: [{ key: 'n', label: '每多少轮' }], commit: 'settings.save' },
        { title: '动作', actions: [{ id: 'go', label: '执行' }], commit: 'ignored' },
      ],
    });
    expect(view.sections?.[0].commit).toBe('settings.save');
    expect(view.sections?.[1].commit).toBeUndefined();
  });

  it('keeps a prose body and row-level wrap / link', () => {
    const view = normalizePluginPanelView({
      title: '需求开发',
      sections: [
        {
          title: '需求描述',
          subtitle: '评审只读提交，不动工作区',
          text: '一句话讲清这次要做什么。\n\n以及这次明确不做什么。',
          rows: [
            { label: '一句话', value: '一段很长的说明', wrap: true },
            { label: '测试环境', value: 'https://example.com/x', link: 'https://example.com/x' },
            { label: '状态', value: '就绪' },
          ],
        },
      ],
    });
    const section = view.sections?.[0];
    expect(section?.subtitle).toBe('评审只读提交，不动工作区');
    expect(section?.text).toContain('明确不做什么');
    expect(section?.rows?.[0].wrap).toBe(true);
    expect(section?.rows?.[1].link).toBe('https://example.com/x');
    // 没声明的一律不带：默认单行省略、默认不是链接。
    expect(section?.rows?.[2].wrap).toBeUndefined();
    expect(section?.rows?.[2].link).toBeUndefined();
  });

  it('一块只有正文的 section 也算有内容', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      sections: [{ title: '结论', text: '这次改动只动了插件面板。' }, { text: '' }],
    });
    expect(view.sections).toHaveLength(1);
    expect(view.sections?.[0].text).toBe('这次改动只动了插件面板。');
  });

  it('Markdown 正文与纯文本正文各走各的，同时给时按 Markdown 画', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      sections: [
        { title: '角色描述', markdown: '## 身份\n\n- 一条\n- 另一条' },
        { title: '两样都给', text: '纯文本', markdown: '**Markdown**' },
      ],
    });
    expect(view.sections?.[0].markdown).toBe('## 身份\n\n- 一条\n- 另一条');
    expect(view.sections?.[0].text).toBeUndefined();
    // 一个分区的正文只有一处：同时给了两种，留能排版的那种
    expect(view.sections?.[1].markdown).toBe('**Markdown**');
    expect(view.sections?.[1].text).toBeUndefined();
  });

  it('Markdown 为空且没有别的字段的 section 被丢掉', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      sections: [{ markdown: '   ' }],
    });
    expect(view.sections).toBeUndefined();
  });

  it('falls back to the plugin name and drops malformed entries', () => {
    const view = normalizePluginPanelView(
      {
        title: '   ',
        status: { label: '', tone: 'nope' },
        sections: [
          { rows: [{ label: '' }], items: [{ key: '', label: 'x' }], fields: [{ key: 'k' }], actions: [{ id: '' }] },
          { title: '只有标题' },
        ],
      },
      '需求开发',
    );
    expect(view.title).toBe('需求开发');
    expect(view.status).toBeUndefined();
    expect(view.sections).toEqual([{ title: '只有标题' }]);
  });

  it('最多 12 块 section，多出来的截掉（有插件要用满 9 块）', () => {
    const view = normalizePluginPanelView({
      sections: Array.from({ length: 13 }, (_, i) => ({ title: `第 ${i + 1} 块` })),
    });
    expect(view.sections?.length).toBe(12);
    expect(view.sections?.at(-1)?.title).toBe('第 12 块');
  });

  it('truncates long text and caps lists', () => {
    const longText = 'x'.repeat(1000);
    const view = normalizePluginPanelView({
      title: 'T',
      sections: [
        {
          title: 'S',
          rows: Array.from({ length: 100 }, () => ({ label: 'l', value: longText })),
          actions: Array.from({ length: 20 }, (_, index) => ({ id: `a${index}`, label: 'b' })),
        },
      ],
    });
    expect(view.sections?.[0].rows?.length).toBe(40);
    expect(view.sections?.[0].actions?.length).toBe(8);
    expect(view.sections?.[0].rows?.[0].value?.endsWith('…')).toBe(true);
  });

  it('survives non-object input', () => {
    expect(normalizePluginPanelView(null, '插件').title).toBe('插件');
    expect(normalizePluginPanelView('nope', '插件').sections).toBeUndefined();
  });
});

describe('normalizePluginPanelAction', () => {
  it('keeps the one-line answer an action can give', () => {
    expect(normalizePluginPanelActionResult({ message: '  先添加频道  ' })).toEqual({
      message: '先添加频道',
    });
  });

  it('treats anything else as "said nothing"', () => {
    expect(normalizePluginPanelActionResult(undefined)).toEqual({});
    expect(normalizePluginPanelActionResult({ message: 42 })).toEqual({});
    expect(normalizePluginPanelActionResult({ message: 'x'.repeat(300) }).message?.length).toBe(120);
  });

  it('keeps "open my own page" an intent the page can act on', () => {
    // `{}` 是最常见的写法：打开这块面板所属插件的整页，不必复述运行期 id。
    expect(normalizePluginPanelActionResult({ openPage: {} })).toEqual({ openPage: {} });
    expect(normalizePluginPanelActionResult({ openPage: true })).toEqual({ openPage: {} });
    expect(normalizePluginPanelActionResult({ openPage: { pluginId: 'user.demand-dev' } })).toEqual({
      openPage: { pluginId: 'user.demand-dev' },
    });
    expect(
      normalizePluginPanelActionResult({ openPage: { search: { demand: '20261201T101010Z-abc', empty: '' } } }),
    ).toEqual({ openPage: { search: { demand: '20261201T101010Z-abc' } } });
    // 认不出的形状当没写：不拿一个字符串去开页面。
    expect(normalizePluginPanelActionResult({ openPage: 'now' })).toEqual({});
  });

  it('carries text meant for the composer without sending it', () => {
    expect(normalizePluginPanelActionResult({ compose: '  看一眼群消息  ' })).toEqual({
      compose: '看一眼群消息',
    });
    expect(normalizePluginPanelActionResult({ compose: '   ' })).toEqual({});
  });

  it('carries a new-session task and defaults to asking first', () => {
    expect(normalizePluginPanelActionResult({ newSession: { prompt: '复盘' } })).toEqual({
      newSession: { prompt: '复盘' },
    });
    expect(
      normalizePluginPanelActionResult({
        newSession: { prompt: '复盘', role: ' 需求开发 ', cwd: '/tmp/w', confirm: false },
      }),
    ).toEqual({ newSession: { prompt: '复盘', role: '需求开发', cwd: '/tmp/w', confirm: false } });
  });

  it('drops a new-session task without a prompt', () => {
    expect(normalizePluginPanelActionResult({ newSession: { role: '需求开发' } })).toEqual({});
    expect(normalizePluginPanelActionResult({ newSession: { prompt: '   ' } })).toEqual({});
    expect(normalizePluginPanelActionResult({ newSession: '复盘' })).toEqual({});
  });

  it('carries "只放进输入框" only when it is explicitly false', () => {
    expect(normalizePluginPanelActionResult({ newSession: { prompt: '去更新页面', send: false } })).toEqual({
      newSession: { prompt: '去更新页面', send: false },
    });
    // 认不出的值退回默认（发送）：插件笔误不该让一段话默默躺在输入框里没人发现。
    expect(normalizePluginPanelActionResult({ newSession: { prompt: '复盘', send: 'no' } })).toEqual({
      newSession: { prompt: '复盘' },
    });
  });

  it('keeps a dialog table with its columns, cells and links', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: '需求环境',
        subtitle: '这个会话',
        columns: ['类型', '链接'],
        rows: [
          ['PRD', { text: 'https://a/prd', link: 'https://a/prd' }],
          [{ text: '未填写', tone: 'muted' }, ''],
        ],
        note: '在面板里填写',
      },
    });
    expect(result.dialog).toEqual({
      title: '需求环境',
      columns: ['类型', '链接'],
      rows: [
        [{ text: 'PRD' }, { text: 'https://a/prd', link: 'https://a/prd' }],
        [{ text: '未填写', tone: 'muted' }, { text: '' }],
      ],
      subtitle: '这个会话',
      note: '在面板里填写',
    });
  });

  it('drops a dialog without a title, body or columns', () => {
    expect(normalizePluginPanelActionResult({ dialog: { rows: [['a']] } })).toEqual({});
    expect(normalizePluginPanelActionResult({ dialog: { title: '表', columns: [], rows: [] } })).toEqual({});
    expect(normalizePluginPanelActionResult({ dialog: 'PRD' })).toEqual({});
  });

  it('keeps a QR-only dialog and the "go configure" button', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: '手机访问',
        qr: { value: 'https://mica.example.com/?access=0123456789abcdef', caption: '扫码打开' },
        configure: { label: '去插件页面配置' },
      },
    });
    expect(result.dialog).toEqual({
      title: '手机访问',
      columns: [],
      rows: [],
      qr: { value: 'https://mica.example.com/?access=0123456789abcdef', caption: '扫码打开' },
      configure: { label: '去插件页面配置' },
    });
    // `configure: true` 与 `{}` 一样，只是没写自定义文案
    expect(
      normalizePluginPanelActionResult({ dialog: { title: '手机访问', text: '还没接入', configure: true } })?.dialog
        ?.configure,
    ).toEqual({});
  });

  it('keeps the "open panel" button next to "go configure"', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: '手机访问',
        text: '还没接入',
        configure: { label: '去插件页面配置' },
        panel: { label: '首次部署' },
      },
    });
    expect(result.dialog?.configure).toEqual({ label: '去插件页面配置' });
    expect(result.dialog?.panel).toEqual({ label: '首次部署' });
  });

  it('drops a QR block without content', () => {
    expect(normalizePluginPanelActionResult({ dialog: { title: '手机访问', qr: { value: '  ' } } })).toEqual({});
  });

  it('keeps a prose-only dialog without a table', () => {
    const result = normalizePluginPanelActionResult({
      dialog: { title: '需求描述', text: '这个需求是给客服加一个入口。\n改完之后新建单据更快。' },
    });
    expect(result.dialog).toEqual({
      title: '需求描述',
      columns: [],
      rows: [],
      text: '这个需求是给客服加一个入口。\n改完之后新建单据更快。',
    });
  });

  it('trims cells to the column count and drops empty rows', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: '表',
        columns: ['A', 'B'],
        rows: [['1', '2', '多余'], ['', ''], 'not-a-row', ['只有一格']],
      },
    });
    expect(result.dialog?.rows).toEqual([
      [{ text: '1' }, { text: '2' }],
      [{ text: '只有一格' }, { text: '' }],
    ]);
  });

  it('keeps action, key and string values only', () => {
    const action = normalizePluginPanelAction({ action: 'channel.add', key: 12, values: { a: 'x', b: 3, c: '  y  ' } });
    expect(action).toEqual({ action: 'channel.add', values: { a: 'x', c: 'y' } });
  });

  it('rejects a missing action id', () => {
    expect(normalizePluginPanelAction({})).toBeNull();
    expect(normalizePluginPanelAction({ action: '  ' })).toBeNull();
  });

  it('carries the whole document an in-place editor submits', () => {
    const text = '# 身份\n\n'.repeat(400);
    const action = normalizePluginPanelAction({ action: 'role.save', text });
    // 整篇正文走自己的通道：`values` 里每个值 2000 字上限，装不下一份文档
    expect(action?.text).toBe(text);
    expect(action?.text?.length).toBeGreaterThan(2000);
  });

  it('preserves empty documents and rejects oversized writes before dispatch', () => {
    expect(normalizePluginPanelAction({ action: 'save', text: '' })).toEqual({ action: 'save', text: '' });
    expect(normalizePluginPanelAction({ action: 'save', text: 'x'.repeat(MAX_EDITOR_TEXT) })?.text).toHaveLength(
      MAX_EDITOR_TEXT,
    );
    let dispatched = false;
    expect(() => {
      const action = normalizePluginPanelAction({ action: 'save', text: 'x'.repeat(MAX_EDITOR_TEXT + 1) });
      if (action) dispatched = true;
    }).toThrow(/未保存/);
    expect(dispatched).toBe(false);
  });
});

describe('plugin panel openPath', () => {
  it('carries an absolute path and an optional line', () => {
    const result = normalizePluginPanelActionResult({
      openPath: { path: '/Users/me/.mica/plugins/demand-dev/skills/x/SKILL.md', line: 12.7 },
    });
    expect(result.openPath).toEqual({
      path: '/Users/me/.mica/plugins/demand-dev/skills/x/SKILL.md',
      line: 12,
    });
  });

  it('accepts a bare string and drops a path-less object', () => {
    expect(normalizePluginPanelActionResult({ openPath: '/tmp/a.md' }).openPath).toEqual({
      path: '/tmp/a.md',
    });
    expect(normalizePluginPanelActionResult({ openPath: { line: 3 } }).openPath).toBeUndefined();
    expect(normalizePluginPanelActionResult({ openPath: '   ' }).openPath).toBeUndefined();
  });

  it('keeps the form only when the plugin asks for it', () => {
    expect(normalizePluginPanelActionResult({ keepDrafts: true }).keepDrafts).toBe(true);
    // 只认字面 true：`"true"` / 1 这类真值不当成「保留表单」，否则一个手滑的结果会让
    // 提交过的表单看起来没生效。
    expect(normalizePluginPanelActionResult({ keepDrafts: 'true' }).keepDrafts).toBeUndefined();
    expect(normalizePluginPanelActionResult({ message: 'ok' }).keepDrafts).toBeUndefined();
  });

  it('lets an action opt out of the auto-opened panel', () => {
    expect(normalizePluginPanelActionResult({ openPanel: false }).openPanel).toBe(false);
    // 只有明确 false 才生效：true 不改变宿主默认，省略更是照旧。
    expect(normalizePluginPanelActionResult({ openPanel: true }).openPanel).toBeUndefined();
    expect(normalizePluginPanelActionResult({ message: 'ok' }).openPanel).toBeUndefined();
  });

  it('carries focus only when the plugin explicitly asks for it', () => {
    expect(normalizePluginPanelActionResult({ openPath: { path: '/tmp/a.md', focus: true } }).openPath).toEqual({
      path: '/tmp/a.md',
      focus: true,
    });
    // 只认真正的 true：字符串 "true"、1 这类都不能让宿主悄悄切到「只开编辑器」
    expect(normalizePluginPanelActionResult({ openPath: { path: '/tmp/a.md', focus: 'true' } }).openPath).toEqual({
      path: '/tmp/a.md',
    });
    expect(normalizePluginPanelActionResult({ openPath: { path: '/tmp/a.md', focus: false } }).openPath).toEqual({
      path: '/tmp/a.md',
    });
  });
});

describe('PluginPanelRegistry', () => {
  it('registers one panel per plugin and replaces on re-register', () => {
    const registry = new PluginPanelRegistry();
    const first = { view: () => ({ title: 'a' }), action: () => {} };
    const second = { view: () => ({ title: 'b' }), action: () => {} };
    registry.add('p', first);
    const registration = registry.add('p', second);
    expect(registry.get('p')).toBe(second);
    expect(registry.ids()).toEqual(['p']);
    registration.dispose();
    expect(registry.get('p')).toBeNull();
  });

  it('dispose of a replaced handler does not remove the replacement', () => {
    const registry = new PluginPanelRegistry();
    const first = registry.add('p', { view: () => ({ title: 'a' }), action: () => {} });
    registry.add('p', { view: () => ({ title: 'b' }), action: () => {} });
    first.dispose();
    expect(registry.get('p')).not.toBeNull();
  });
});

describe('normalizePluginPanelView shortcut states', () => {
  it('normalizes optional fields and rejects malformed entries', () => {
    const view = normalizePluginPanelView({
      shortcutStates: {
        check: { badge: ' 运行中 ', disabled: true, disabledReason: ' 等待完成 ', extra: 1 },
        enabled: { disabled: false },
        invalid: { badge: 3, disabled: 'true', disabledReason: false },
        'bad key': { badge: 'x' },
        array: [],
      },
    });
    expect(view.shortcutStates).toEqual({
      check: { badge: '运行中', disabled: true, disabledReason: '等待完成' },
      enabled: { disabled: false },
    });
    expect(normalizePluginPanelView({ shortcutStates: [] }).shortcutStates).toBeUndefined();
  });

  it('limits state count and text length and handles special object keys', () => {
    const entries = Object.fromEntries(
      Array.from({ length: 45 }, (_, i) => [`id${i}`, { badge: 'x'.repeat(20), disabledReason: 'y'.repeat(210) }]),
    );
    const states = normalizePluginPanelView({ shortcutStates: entries }).shortcutStates!;
    expect(Object.keys(states)).toHaveLength(40);
    expect(states.id0.badge).toBe(`${'x'.repeat(11)}…`);
    expect(states.id0.disabledReason).toBe(`${'y'.repeat(199)}…`);
    const special = normalizePluginPanelView({
      shortcutStates: JSON.parse('{"__proto__":{"badge":"x"},"constructor":{"disabled":true}}'),
    }).shortcutStates!;
    expect(Object.keys(special)).toEqual(['constructor']);
    expect(special.constructor).toEqual({ disabled: true });
  });
});

describe('normalizePluginPanelView menus', () => {
  it('keeps a menu table with columns and clickable rows', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      menus: {
        reviews: {
          columns: [
            { key: 'project', label: '项目' },
            { key: 'branch', label: '分支', grow: true },
          ],
          rows: [
            {
              action: 'review.open',
              key: 'sass',
              cells: { project: { text: 'sass' }, branch: { text: 'demand-a' } },
            },
            { action: 'review.open', cells: { branch: { text: '缺项目名' } } },
            { key: 'no-action', cells: { project: { text: '点不动' } } },
          ],
        },
      },
    });
    expect(view.menus?.reviews.columns).toEqual([
      { key: 'project', label: '项目' },
      { key: 'branch', label: '分支', grow: true },
    ]);
    expect(view.menus?.reviews.rows).toEqual([
      {
        action: 'review.open',
        key: 'sass',
        cells: { project: { text: 'sass' }, branch: { text: 'demand-a' } },
      },
    ]);
  });

  it('drops menus that are not a table with columns and rows', () => {
    expect(normalizePluginPanelView({ title: 'x', menus: 'nope' }).menus).toBeUndefined();
    expect(normalizePluginPanelView({ title: 'x', menus: { a: 'nope' } }).menus).toBeUndefined();
    expect(normalizePluginPanelView({ title: 'x', menus: { a: { columns: [], rows: [] } } }).menus).toBeUndefined();
    expect(
      normalizePluginPanelView({
        title: 'x',
        menus: { a: { columns: [{ key: 'c', label: '列' }], rows: [] } },
      }).menus,
    ).toBeUndefined();
  });

  // 一条都点不开时，「为什么没有」就是这条菜单的全部内容：只带 note 也是合法菜单。
  it('keeps a menu that is only a note (why there is nothing to pick)', () => {
    expect(
      normalizePluginPanelView({
        title: 'x',
        menus: { reviews: { columns: [], rows: [], note: '1 条记录点不开：目录已经不存在了' } },
      }).menus?.reviews,
    ).toEqual({ columns: [], rows: [], note: '1 条记录点不开：目录已经不存在了' });
    expect(
      normalizePluginPanelView({
        title: 'x',
        menus: {
          reviews: {
            columns: [{ key: 'project', label: '项目' }],
            rows: [{ action: 'review.open', key: 'sass', cells: { project: { text: 'sass' } } }],
            note: '只列现在点得开的',
          },
        },
      }).menus?.reviews.note,
    ).toBe('只列现在点得开的');
  });
});

describe('normalizePluginPanelView shortcuts', () => {
  it('keeps the shortcuts the view hands over, with their action key', () => {
    const view = normalizePluginPanelView({
      title: '快捷按钮',
      shortcuts: [
        { id: 'open-doc', label: ' 打开需求单 ', action: 'run', key: 'open-doc' },
        { id: 'settings', label: '设置', section: '按钮' },
      ],
    });
    expect(view.shortcuts).toEqual([
      { id: 'open-doc', label: '打开需求单', action: 'run', key: 'open-doc' },
      { id: 'settings', label: '设置', section: '按钮' },
    ]);
  });

  it('drops buttons that could not do anything when clicked', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      shortcuts: [
        // 没有 id：宿主没法认「还是那一个按钮」
        { label: '空的', action: 'run' },
        // id 不符合约定（会当成 key 与 shortcutStates 的键）
        { id: 'Bad Id', label: '大写', action: 'run' },
        { id: 'ok', label: '没有落点' },
        { id: 'ok', label: '重复的 id', action: 'run' },
        { id: 'fine', label: '好的', action: 'run' },
      ],
    });
    expect(view.shortcuts).toEqual([{ id: 'fine', label: '好的', action: 'run' }]);
  });

  it('leaves the field out when the view gives no usable button', () => {
    expect(normalizePluginPanelView({ title: 'x', shortcuts: [] }).shortcuts).toBeUndefined();
    expect(normalizePluginPanelView({ title: 'x', shortcuts: 'nope' }).shortcuts).toBeUndefined();
  });

  it('keeps a runtime shortcut that only opens a dynamic menu', () => {
    const view = normalizePluginPanelView({
      title: '快捷按钮',
      menus: {
        'pick-demand': {
          columns: [{ key: 'label', label: '需求', grow: true }],
          rows: [{ key: 'demand:a', action: 'select', cells: { label: { text: '需求 A' } } }],
        },
      },
      shortcuts: [
        { id: 'pick-demand', label: '需求：需求 A', menu: 'pick-demand', key: 'demand' },
        // menu 名过长（与 menus 的 key 上限一致）就当没写；既没有 menu 也没有 action/section 就丢掉
        { id: 'too-long', label: '太长', menu: 'm'.repeat(41) },
        { id: 'blank-menu', label: '空菜单', menu: '   ' },
      ],
    });
    expect(view.shortcuts).toEqual([
      { id: 'pick-demand', label: '需求：需求 A', menu: 'pick-demand', key: 'demand' },
    ]);
  });
});

describe('normalizePluginPanelActionResult openReview', () => {
  it('keeps a browser-openable address and drops anything else', () => {
    expect(normalizePluginPanelActionResult({ openExternal: 'https://mis.example.com/pre' }).openExternal).toBe(
      'https://mis.example.com/pre',
    );
    expect(normalizePluginPanelActionResult({ openExternal: 'mailto:qa@example.com' }).openExternal).toBe(
      'mailto:qa@example.com',
    );
    // 到了宿主手里会变成一次导航，用户还看不出发生了什么
    expect(normalizePluginPanelActionResult({ openExternal: 'javascript:alert(1)' }).openExternal).toBeUndefined();
    expect(normalizePluginPanelActionResult({ openExternal: 'file:///etc/passwd' }).openExternal).toBeUndefined();
  });

  it('keeps the repository, base, head and label', () => {
    const result = normalizePluginPanelActionResult({
      openReview: {
        cwd: '/tmp/wt/mica-code',
        base: 'main',
        head: 'demand-1102',
        label: 'mica · demand-1102',
      },
    });
    expect(result.openReview).toEqual({
      cwd: '/tmp/wt/mica-code',
      base: 'main',
      head: 'demand-1102',
      label: 'mica · demand-1102',
    });
  });

  it('leaves the base out when the plugin does not name one, and rejects a result without a path', () => {
    // 不补 `master`：仓库的默认分支可能是 `main`，编一个会让宿主落进「无法解析基线」。
    expect(normalizePluginPanelActionResult({ openReview: { cwd: '/tmp/a' } }).openReview).toEqual({
      cwd: '/tmp/a',
    });
    expect(normalizePluginPanelActionResult({ openReview: { base: 'master' } }).openReview).toBeUndefined();
  });
});

describe('normalizePluginPanelView shortcut style', () => {
  it('keeps the look the plugin asked for', () => {
    const view = normalizePluginPanelView({
      title: 'x',
      shortcuts: [
        {
          id: 'open',
          label: '打开',
          action: 'run',
          style: { icon: 'globe', color: 'accent', shape: 'soft', iconOnly: true },
        },
      ],
    });
    expect(view.shortcuts?.[0].style).toEqual({
      icon: 'globe',
      color: 'accent',
      shape: 'soft',
      iconOnly: true,
    });
  });

  it('drops a look it cannot draw instead of guessing', () => {
    // 拼错的颜色名不该变成「没有颜色的强调按钮」
    expect(
      normalizePluginPanelView({
        title: 'x',
        shortcuts: [{ id: 'a', label: 'A', action: 'run', style: { color: 'purple' } }],
      }).shortcuts?.[0].style,
    ).toBeUndefined();
    expect(
      normalizePluginPanelView({
        title: 'x',
        shortcuts: [{ id: 'a', label: 'A', action: 'run', style: { shape: 'round' } }],
      }).shortcuts?.[0].style,
    ).toBeUndefined();
    expect(
      normalizePluginPanelView({ title: 'x', shortcuts: [{ id: 'a', label: 'A', action: 'run', style: 'big' }] })
        .shortcuts?.[0].style,
    ).toBeUndefined();
  });
});

describe('normalizePluginPanelActionResult dialog', () => {
  it('carries markdown and the dialog buttons back to the page', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: '两条候选',
        markdown: '- A\n- B',
        text: '会被 markdown 顶掉的一段话',
        actions: [
          { id: 'dialog', key: 'pick:0', label: '打开 A', tone: 'primary' },
          { id: 'dialog', key: 'pick:1', label: '追问', tone: 'ghost' },
        ],
      },
    });
    expect(result.dialog?.markdown).toBe('- A\n- B');
    expect(result.dialog?.text).toBe('会被 markdown 顶掉的一段话');
    expect(result.dialog?.actions).toEqual([
      { id: 'dialog', key: 'pick:0', label: '打开 A', tone: 'primary' },
      { id: 'dialog', key: 'pick:1', label: '追问', tone: 'ghost' },
    ]);
  });

  it('caps the dialog buttons and drops ones with no id or label', () => {
    const result = normalizePluginPanelActionResult({
      dialog: {
        title: 'x',
        text: 'y',
        actions: [
          { id: 'a', label: '1' },
          { id: '', label: '没好 id' },
          { id: 'b', label: '' },
          { id: 'c', label: '3' },
          { id: 'd', label: '4' },
          { id: 'e', label: '5' },
        ],
      },
    });
    expect(result.dialog?.actions?.map((action) => action.label)).toEqual(['1', '3', '4']);
  });

  it('keeps a dialog that only has buttons (an explanation can be the title)', () => {
    const result = normalizePluginPanelActionResult({
      dialog: { title: '选一个', actions: [{ id: 'pick', label: 'A' }] },
    });
    expect(result.dialog?.title).toBe('选一个');
    expect(result.dialog?.rows).toEqual([]);
  });
});
