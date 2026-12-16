import { describe, expect, it } from 'vitest';
import {
  QUICK_BUTTON_LIMIT,
  formatQuickButtons,
  isOpenableUrl,
  newButtonId,
  normalizeQuickButtonsState,
  readQuickButtons,
  replaceQuickButtons,
} from './buttons.js';

const button = (over: Record<string, unknown> = {}) => ({
  label: '看报告',
  url: 'https://example.com/report',
  ...over,
});

describe('normalizeQuickButtonsState', () => {
  it('keeps valid buttons and drops the ones that cannot be clicked', () => {
    const state = normalizeQuickButtonsState({
      version: 1,
      buttons: [
        button({ id: 'report', description: '构建报告' }),
        button({ id: 'no-label', label: '' }),
        button({ id: 'bad-url', url: 'javascript:alert(1)' }),
        button({ id: 'Bad Id' }),
        // 旧形态（有 kind / 没有 url）不再支持：读到时整条丢掉。
        { id: 'legacy', label: '旧按钮', kind: 'open', url: 'https://example.com' },
      ],
    });
    expect(state.version).toBe(2);
    expect(state.selections).toEqual({});
    expect(state.buttons.map((entry) => entry.id)).toEqual(['report', 'legacy']);
    expect(state.buttons[0]).toEqual({
      id: 'report',
      label: '看报告',
      url: 'https://example.com/report',
      description: '构建报告',
    });
  });

  it('drops duplicate ids', () => {
    const buttons = readQuickButtons({ buttons: [button({ id: 'a' }), button({ id: 'a', label: '重复' })] });
    expect(buttons.map((entry) => entry.label)).toEqual(['看报告']);
  });

  it('never returns more than the limit, even if the state file holds more', () => {
    const many = Array.from({ length: QUICK_BUTTON_LIMIT + 3 }, (_, index) => button({ id: `b${index}` }));
    expect(readQuickButtons({ buttons: many })).toHaveLength(QUICK_BUTTON_LIMIT);
  });

  it('treats junk as an empty row', () => {
    expect(readQuickButtons(null)).toEqual([]);
    expect(readQuickButtons({ buttons: 'nope' })).toEqual([]);
    expect(readQuickButtons({ buttons: [null, 3, 'x'] })).toEqual([]);
  });

  it('keeps the selected values of project selectors and drops junk keys', () => {
    const state = normalizeQuickButtonsState({
      version: 2,
      buttons: [],
      selections: {
        demand: '2026-12-11-qiwei-replace-staff',
        'Bad Key': 'x',
        empty: '   ',
        other: 3,
      },
    });
    expect(state.selections).toEqual({ demand: '2026-12-11-qiwei-replace-staff' });
  });

  it('clips the label and the description instead of rejecting them', () => {
    const [entry] = readQuickButtons({
      buttons: [button({ id: 'long', label: '很长'.repeat(20), description: '说明'.repeat(200) })],
    });
    expect(entry?.label).toHaveLength(12);
    expect(entry?.description?.length).toBe(120);
  });
});

describe('replaceQuickButtons', () => {
  it('derives ids from latin labels and falls back to numbered ones', () => {
    const buttons = replaceQuickButtons([button({ label: 'Report' }), button({ label: '看报告' })]);
    expect(buttons.map((entry) => entry.id)).toEqual(['report', 'button-1']);
  });

  it('keeps an explicit id and rejects the whole row when one button is unusable', () => {
    expect(replaceQuickButtons([button({ id: 'keep-me' })])[0]?.id).toBe('keep-me');
    expect(() => replaceQuickButtons([button({ id: 'ok' }), { label: '没有地址' }])).toThrow('http');
    expect(() => replaceQuickButtons([button({ id: 'a' }), button({ id: 'a' })])).toThrow('唯一');
    expect(() => replaceQuickButtons([button({ id: 'BAD' })])).toThrow('不合法');
  });

  it('refuses a row that is too long', () => {
    const many = Array.from({ length: QUICK_BUTTON_LIMIT + 1 }, (_, index) => button({ id: `b${index}` }));
    expect(() => replaceQuickButtons(many)).toThrow(`最多 ${QUICK_BUTTON_LIMIT} 个`);
  });

  it('accepts an empty row: that is how the row is taken away', () => {
    expect(replaceQuickButtons([])).toEqual([]);
  });
});

describe('isOpenableUrl', () => {
  it('only accepts http(s)', () => {
    expect(isOpenableUrl('https://example.com')).toBe(true);
    expect(isOpenableUrl('http://127.0.0.1:3000/a?b=1')).toBe(true);
    expect(isOpenableUrl('file:///etc/passwd')).toBe(false);
    expect(isOpenableUrl('example.com')).toBe(false);
  });
});

describe('newButtonId', () => {
  it('numbers around collisions', () => {
    const taken = new Set(['report']);
    expect(newButtonId('report', taken)).toBe('report-1');
    expect(newButtonId('', taken)).toBe('button-1');
  });
});

describe('formatQuickButtons', () => {
  it('describes the row differently for a desktop host and for the CLI', () => {
    const buttons = replaceQuickButtons([button({ id: 'report', description: '构建报告' })]);
    expect(formatQuickButtons(buttons, { desktop: true })).toContain('显示在输入框上方');
    const cli = formatQuickButtons(buttons, { desktop: false });
    expect(cli).toContain('直接用下面的链接');
    expect(cli).toContain('- 看报告 → https://example.com/report（构建报告）');
  });

  it('says the row is gone when it is empty', () => {
    expect(formatQuickButtons([], { desktop: true })).toContain('已经收起来');
    expect(formatQuickButtons([], { desktop: false })).toBe('当前会话没有快捷按钮。');
  });
});
