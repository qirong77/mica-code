import { describe, expect, it, vi } from 'vitest';
import type {
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelHandler,
  PluginPanelView,
  PluginPanelViewInput,
} from '@packages/mica-plugin/index.js';
import type { QuickButton } from './buttons.js';
import { RUN_ACTION, SELECT_ACTION, createPanelHandler } from './panel.js';
import type { ProjectQuickButtons } from './project.js';

/** 宿主接口允许 `view` / `action` 返回 Promise，测试里统一按同步值用。 */
type Handler = {
  view(input: PluginPanelViewInput): PluginPanelView;
  action(input: PluginPanelActionInput): Promise<PluginPanelActionResult>;
};

const button = (over: Partial<QuickButton> = {}): QuickButton => ({
  id: 'report',
  label: '看报告',
  url: 'https://example.com/report',
  ...over,
});

function harness(
  initial: QuickButton[] = [],
  options: {
    browser?: 'ok' | 'fail';
    project?: ProjectQuickButtons;
    selections?: Record<string, string>;
  } = {},
) {
  const openBrowser = vi.fn(async () =>
    options.browser === 'fail' ? { ok: false as const, error: '受控浏览器不可用' } : { ok: true as const },
  );
  let selections = { ...(options.selections ?? {}) };
  const writeSelection = vi.fn((selectorId: string, value: string) => {
    selections = { ...selections, [selectorId]: value };
  });
  const raw: PluginPanelHandler = createPanelHandler({
    read: () => initial,
    readProject: options.project ? () => options.project! : undefined,
    readSelections: () => selections,
    writeSelection: options.project ? writeSelection : undefined,
    openBrowser: openBrowser as never,
  });
  const handler: Handler = {
    view: (input) => raw.view(input) as PluginPanelView,
    action: async (input) => (await raw.action(input)) || {},
  };
  return { handler, openBrowser, writeSelection, selections: () => selections };
}

describe('quick-buttons view', () => {
  it('turns each stored button into one shortcut with a hover description', () => {
    const { handler } = harness([button({ description: '构建报告，5 个失败' })]);
    const view = handler.view({ role: 'default' });

    expect(view.title).toBe('快捷按钮');
    // 抽屉只是看一眼：没有输入框、没有增删动作，内容全由模型决定。
    expect(view.sections?.[0]?.fields).toBeUndefined();
    expect(view.sections?.[0]?.actions).toBeUndefined();
    expect(view.sections?.[0]?.items).toEqual([
      {
        key: 'report',
        label: '看报告',
        value: 'https://example.com/report · 构建报告，5 个失败',
      },
    ]);
    expect(view.shortcuts).toEqual([
      {
        id: 'report',
        label: '看报告',
        action: RUN_ACTION,
        key: 'report',
        preview: {
          title: '看报告',
          text: '构建报告，5 个失败',
          note: 'https://example.com/report',
        },
      },
    ]);
  });

  it('falls back to the address when the button has no description', () => {
    const { handler } = harness([button()]);
    expect(handler.view({ role: 'default' }).shortcuts![0]?.preview).toEqual({
      title: '看报告',
      text: 'https://example.com/report',
      note: 'https://example.com/report',
    });
  });

  it('shows nothing when the session has no buttons', () => {
    const { handler } = harness();
    const view = handler.view({ role: 'default' });
    expect(view.shortcuts).toEqual([]);
    expect(view.subtitle).toContain('还没有入口');
  });
});

describe('quick-buttons action', () => {
  it('opens the address in the controlled browser', async () => {
    const { handler, openBrowser } = harness([button()]);
    const result = await handler.action({ action: RUN_ACTION, key: 'report' });

    expect(openBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://example.com/report', label: '看报告' }),
    );
    expect(result).toEqual({ message: '已在受控浏览器打开' });
  });

  it('falls back to the system browser when the controlled one is unavailable', async () => {
    const { handler } = harness([button()], { browser: 'fail' });
    const result = await handler.action({ action: RUN_ACTION, key: 'report' });

    expect(result.outcome).toBe('partial');
    expect(result.code).toBe('browser_fallback');
    expect(result.openExternal).toBe('https://example.com/report');
    expect(result.message).toContain('受控浏览器不可用');
  });

  it('declines a button that is no longer in the row', async () => {
    const { handler, openBrowser } = harness();
    const result = await handler.action({ action: RUN_ACTION, key: 'report' });

    expect(openBrowser).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'declined', code: 'button_removed' });
  });

  it('declines an action it does not know', async () => {
    const { handler } = harness([button()]);
    expect(await handler.action({ action: 'add', key: 'report' })).toMatchObject({
      outcome: 'declined',
      code: 'unknown_action',
    });
  });

  it('opens a project-config button through its cfg: key', async () => {
    const project: ProjectQuickButtons = {
      buttons: [{ id: 'board', label: '看板', url: 'http://127.0.0.1:5288/' }],
      selectors: [],
    };
    const { handler, openBrowser } = harness([], { project });
    const result = await handler.action({ action: RUN_ACTION, key: 'cfg:board' });
    expect(openBrowser).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://127.0.0.1:5288/', label: '看板' }),
    );
    expect(result).toEqual({ message: '已在受控浏览器打开' });
    // 项目配置里的按钮不该用裸 id 命中模型那一排
    expect(await handler.action({ action: RUN_ACTION, key: 'board' })).toMatchObject({
      outcome: 'declined',
      code: 'button_removed',
    });
  });
});

const projectWithSelector = (): ProjectQuickButtons => ({
  buttons: [],
  selectors: [
    {
      id: 'demand',
      label: '需求',
      options: [
        { value: 'demand-a', label: '需求 A', detail: 'doing' },
        { value: 'demand-b', label: '需求 B', detail: '待验收' },
      ],
    },
  ],
});

describe('quick-buttons selector', () => {
  it('renders one pill per selector with a dynamic menu of its options', () => {
    const { handler } = harness([], { project: projectWithSelector(), selections: { demand: 'demand-a' } });
    const view = handler.view({ role: 'default' });

    expect(view.shortcuts).toEqual([
      {
        id: 'pick-demand',
        label: '需求：需求 A',
        menu: 'pick-demand',
        key: 'demand',
        style: { icon: 'clipboard-list' },
      },
    ]);
    expect(view.menus?.['pick-demand']).toEqual({
      columns: [
        { key: 'label', label: '需求', grow: true },
        { key: 'detail', label: '状态' },
      ],
      rows: [
        {
          key: 'demand:demand-a',
          action: SELECT_ACTION,
          cells: {
            label: { text: '✓ 需求 A', tone: 'accent' },
            detail: { text: 'doing' },
          },
        },
        {
          key: 'demand:demand-b',
          action: SELECT_ACTION,
          cells: {
            label: { text: '需求 B' },
            detail: { text: '待验收' },
          },
        },
      ],
    });
    expect(view.sections?.[0]?.items?.some((item) => item.key === 'pick:demand')).toBe(true);
  });

  it('shows the unselected placeholder in accent until the user picks one', () => {
    const { handler } = harness([], { project: projectWithSelector() });
    const shortcut = handler.view({ role: 'default' }).shortcuts![0];
    expect(shortcut?.label).toBe('需求：未选');
    expect(shortcut?.style).toEqual({ icon: 'clipboard-list', color: 'accent' });
    expect(shortcut?.preview).toBeUndefined();
  });

  it('writes the picked value into session state and reports it back', async () => {
    const { handler, writeSelection, selections } = harness([], { project: projectWithSelector() });
    const result = await handler.action({ action: SELECT_ACTION, key: 'demand:demand-b' });

    expect(writeSelection).toHaveBeenCalledWith('demand', 'demand-b');
    expect(selections()).toEqual({ demand: 'demand-b' });
    expect(result).toMatchObject({ outcome: 'success', code: 'selection_saved' });
    expect(result.message).toContain('需求：需求 B');
    // 选中之后提示词读的就是这一份
    expect(handler.view({ role: 'default' }).shortcuts![0]?.label).toBe('需求：需求 B');
  });

  it('declines a selection for a selector or option that no longer exists', async () => {
    const { handler, writeSelection } = harness([], { project: projectWithSelector() });
    expect(await handler.action({ action: SELECT_ACTION, key: 'demand:demand-c' })).toMatchObject({
      outcome: 'declined',
      code: 'option_removed',
    });
    expect(await handler.action({ action: SELECT_ACTION, key: 'gone:demand-a' })).toMatchObject({
      outcome: 'declined',
      code: 'selector_missing',
    });
    expect(await handler.action({ action: SELECT_ACTION, key: 'junk' })).toMatchObject({
      outcome: 'declined',
      code: 'unknown_option',
    });
    expect(writeSelection).not.toHaveBeenCalled();
  });

  it('declines to save when the host offers no selection writer', async () => {
    const raw = createPanelHandler({ read: () => [], readProject: projectWithSelector });
    const result = await raw.action({ action: SELECT_ACTION, key: 'demand:demand-a' });
    expect(result).toMatchObject({ outcome: 'declined', code: 'selection_unavailable' });
  });

  it('keeps the selector pill inside the host limit even when the model fills the row', () => {
    const many = Array.from({ length: 6 }, (_, index) =>
      button({ id: `b${index}`, label: `B${index}`, url: `https://example.com/${index}` }),
    );
    const project: ProjectQuickButtons = {
      ...projectWithSelector(),
      buttons: Array.from({ length: 6 }, (_, index) => ({
        id: `cfg${index}`,
        label: `C${index}`,
        url: `https://example.com/c${index}`,
      })),
    };
    const { handler } = harness(many, { project, selections: { demand: 'demand-a' } });
    const shortcuts = handler.view({ role: 'default' }).shortcuts!;
    expect(shortcuts).toHaveLength(8);
    expect(shortcuts[0]?.id).toBe('pick-demand');
  });
});
