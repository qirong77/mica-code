import { describe, expect, it } from 'vitest';
import { QuickButtonsTool } from './QuickButtonsTool.js';
import type { QuickButton } from './buttons.js';

function storeOf(initial: QuickButton[] = []) {
  let buttons = initial;
  return {
    read: () => buttons,
    write: (next: QuickButton[]) => {
      buttons = next;
    },
    get current() {
      return buttons;
    },
  };
}

const button = (over: Record<string, unknown> = {}) => ({
  label: '看报告',
  url: 'https://example.com/report',
  ...over,
});

describe('quick_buttons', () => {
  it('is a session-state tool, not a read-only one', () => {
    const tool = new QuickButtonsTool(storeOf(), { desktop: true });
    expect(tool.name).toBe('quick_buttons');
    expect(tool.readOnly).toBe(false);
    expect(tool.input_schema.required).toEqual(['buttons']);
  });

  it('replaces the whole row and reports it back', async () => {
    const store = storeOf();
    const tool = new QuickButtonsTool(store, { desktop: true });

    const text = await tool.execute({ buttons: [button({ description: '构建报告' })] });

    expect(store.current).toHaveLength(1);
    // 中文标签派不出 ASCII slug，id 就按序号排：只要稳定、可点就行。
    expect(store.current[0]).toMatchObject({ id: 'button-1', label: '看报告', description: '构建报告' });
    expect(text).toContain('已换成 1 个快捷按钮');
    expect(text).toContain('看报告 → https://example.com/report（构建报告）');
  });

  it('replaces instead of appending on the next call', async () => {
    const store = storeOf();
    const tool = new QuickButtonsTool(store, { desktop: true });

    await tool.execute({ buttons: [button(), button({ label: '看日志', url: 'https://example.com/log' })] });
    await tool.execute({ buttons: [button({ label: '看日志', url: 'https://example.com/log' })] });

    expect(store.current.map((entry) => entry.label)).toEqual(['看日志']);
  });

  it('takes the row away with an empty array', async () => {
    const store = storeOf([{ id: 'report', label: '看报告', url: 'https://example.com' }]);
    const tool = new QuickButtonsTool(store, { desktop: true });

    const text = await tool.execute({ buttons: [] });

    expect(store.current).toEqual([]);
    expect(text).toContain('已收起快捷按钮');
  });

  it('leaves the stored row untouched when one button is unusable', async () => {
    const original: QuickButton[] = [{ id: 'report', label: '看报告', url: 'https://example.com' }];
    const store = storeOf(original);
    const tool = new QuickButtonsTool(store, { desktop: true });

    await expect(tool.execute({ buttons: [button({ id: 'other' }), { label: '没有地址' }] })).rejects.toThrow('http');
    expect(store.current).toEqual(original);
  });

  it('asks for the whole row instead of silently clearing it', async () => {
    const store = storeOf();
    const tool = new QuickButtonsTool(store, { desktop: true });
    await expect(tool.execute({})).rejects.toThrow('一整排按钮');
    expect(store.current).toEqual([]);
  });

  it('describes the call for the tool row', () => {
    const tool = new QuickButtonsTool(storeOf(), { desktop: true });
    expect(tool.onToolUseDisplayText({ buttons: [] })).toBe('Removing quick buttons');
    expect(tool.onToolUseDisplayText({ buttons: [button()] })).toBe('Placing 1 quick button');
    expect(tool.onToolUseDisplayText({ buttons: [button(), button()] })).toBe('Placing 2 quick buttons');
  });
});
