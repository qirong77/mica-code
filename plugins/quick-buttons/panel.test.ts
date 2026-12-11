import { describe, expect, it, vi } from 'vitest';
import type {
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelHandler,
  PluginPanelView,
  PluginPanelViewInput,
} from '@packages/mica-plugin/index.js';
import type { QuickButton } from './buttons.js';
import { RUN_ACTION, createPanelHandler } from './panel.js';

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

function harness(initial: QuickButton[] = [], options: { browser?: 'ok' | 'fail' } = {}) {
  const openBrowser = vi.fn(async () =>
    options.browser === 'fail' ? { ok: false as const, error: '受控浏览器不可用' } : { ok: true as const },
  );
  const raw: PluginPanelHandler = createPanelHandler({ read: () => initial, openBrowser: openBrowser as never });
  const handler: Handler = {
    view: (input) => raw.view(input) as PluginPanelView,
    action: async (input) => (await raw.action(input)) || {},
  };
  return { handler, openBrowser };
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
});
