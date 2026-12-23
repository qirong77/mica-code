import { readFileSync } from 'node:fs';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArcoProvider, Input } from '@mica-config-ui/web';
import { Launcher } from './desktop.jsx';

vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: vi.fn(react.useState) };
});

const css = readFileSync(new URL('./desktop.css', import.meta.url), 'utf8');
const inputSelector = '.global-search .global-search-input.arco-input';
// 输入框的规则都挂在 `#root` 下：设置页那套通用输入框皮肤在桌面端也生效，聚焦时
// 会比「三个类名」多出一圈强调色边 + 1px 外发光，浮窗里就多出一个独立的框。
const rootedInputSelector = `#root ${inputSelector}`;

// These assertions pin the plugin's local CSS contract alongside the real shared controls.
// 选择器可能被 Prettier 折成多行（`(` / `)` 内侧也会被折出空白），比对前先压平。
const flatten = (value: string) =>
  value.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();

function declarations(selector: string): Record<string, string> {
  const haystack = flatten(css);
  const needle = `${flatten(selector)} {`;
  const start = haystack.indexOf(needle);
  expect(start, `missing local rule: ${selector}`).toBeGreaterThanOrEqual(0);
  const body = haystack.slice(start + needle.length).split('}')[0]!;
  return Object.fromEntries(
    body
      .split(';')
      .map((declaration) => declaration.trim())
      .filter(Boolean)
      .map((declaration) => {
        const colon = declaration.indexOf(':');
        return [declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim()];
      }),
  );
}

beforeEach(() => vi.stubGlobal('React', React));
afterEach(() => {
  vi.mocked(React.useState).mockReset();
  vi.unstubAllGlobals();
});

it('读取失败显示紧凑错误条，而不是无结果提示', () => {
  // query、revision、result、active、loading、opening、error
  for (const value of ['', 0, null, 0, false, false, '搜索失败']) {
    vi.mocked(React.useState).mockReturnValueOnce([value, vi.fn()]);
  }
  const html = renderToStaticMarkup(React.createElement(Launcher, { api: { launcher: {} }, onClose: undefined }));
  expect(html).toContain('role="alert"');
  expect(html).toContain('arco-alert-error');
  expect(html).toContain('margin-bottom:0');
  expect(html).toContain('搜索失败');
  expect(html).not.toContain('global-search-empty');
});

describe('global search input styling', () => {
  it('attaches the local styling class to the real shared Arco combobox', () => {
    // Server rendering runs the real Input without a browser or launcher effects.
    const html = renderToStaticMarkup(
      React.createElement(ArcoProvider, {
        children: React.createElement(Launcher, { api: { launcher: {} }, onClose: undefined }),
      }),
    );
    const input = html.match(/<input\b[^>]*>/g)?.find((tag) => tag.includes('global-search-input'));

    expect(input).toBeDefined();
    const classes = input?.match(/class="([^"]+)"/)?.[1]?.split(/\s+/);
    expect(classes).toContain('arco-input');
    expect(classes).toContain('global-search-input');
    expect(input).toContain('role="combobox"');
    expect(input).toContain('aria-label="搜索文件或文件夹"');
    expect(input).toContain('placeholder="搜索文件或文件夹…"');
  });

  it('fills the search row and inherits its typography instead of scoped form dimensions', () => {
    expect(declarations('.mica-config-ui.global-search')).toMatchObject({
      'font-size': '13px',
      'line-height': '1.5',
    });
    expect(declarations('.global-search-head')).toMatchObject({ height: '42px' });
    expect(declarations(rootedInputSelector)).toEqual({
      width: 'auto',
      'min-width': '0',
      flex: '1 1 auto',
      height: '100%',
      padding: '0',
      border: 'none',
      'border-radius': '0',
      background: 'transparent',
      outline: 'none',
      'box-shadow': 'none',
      color: 'inherit',
      font: 'inherit',
    });
    // app.css 在窄屏还有一条无层级的 `#root input` 规则；浮窗宽度正好命中它，
    // 所以字号也由上面这条带 `#root` 的规则一起钉住（不再单独写第二条）。
    expect(css).not.toContain('!important');
    expect(css).not.toMatch(/(?:^|})\s*\.arco-input(?:[\s:.,{])/);
  });

  it('keeps hover, keyboard focus and disabled states borderless without resizing', () => {
    // 聚焦态也必须无框：否则设置页皮肤会在这里画一圈框，看起来像行里套了个输入框。
    expect(
      declarations(
        `${rootedInputSelector}:is(:hover, :focus, :focus-visible, .arco-input-focus, :disabled, .arco-input-disabled)`,
      ),
    ).toEqual({ border: 'none', outline: 'none', background: 'transparent', 'box-shadow': 'none' });
    expect(declarations(`${inputSelector}:disabled`)).toEqual({
      color: 'var(--color-fg-muted, var(--text-soft))',
    });

    const html = renderToStaticMarkup(
      React.createElement(ArcoProvider, {
        children: React.createElement(Input, { className: 'global-search-input', disabled: true }),
      }),
    );
    expect(html).toContain('arco-input-disabled');
    expect(html).toMatch(/<input\b[^>]*\bdisabled=""/);
  });

  it('uses the theme secondary color for the placeholder in both appearances', () => {
    expect(declarations(`${inputSelector}::placeholder`)).toEqual({
      color: 'var(--color-fg-muted, var(--text-soft))',
      opacity: '1',
    });
  });
});

