import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchSettings, revealSetting } from './settingsSearch.js';
import { AppearancePage } from './pages/AppearancePage.js';
import { setConfigWebThemeHost, THEME_OPTIONS } from './theme.js';
import { SettingsSearch } from './layout/SettingsSearch.js';

const sections = ['appearance', 'config', 'network', 'plugins', 'mcp', 'capabilities'] as const;

afterEach(() => {
  setConfigWebThemeHost(null);
  vi.unstubAllGlobals();
});

describe('设置搜索与定位', () => {
  it.each([
    ['主题', 'theme'],
    ['tokyo NIGHT', 'theme'],
    ['PROXY', 'network-proxy-mode'],
    ['代理', 'network-proxy-mode'],
    ['默认模型', 'default-model-name'],
    ['model', 'default-model-name'],
    ['API key', 'providers'],
    ['插件', 'plugins'],
    ['ＭＣＰ', 'mcp-servers'],
  ])('%s → %s', (query, anchor) => {
    expect(searchSettings(query, sections)[0].anchor).toBe(anchor);
  });

  it('uses visible sections and matches all terms', () => {
    expect(searchSettings('stats', sections)).toEqual([]);
    expect(searchSettings('theme', ['plugins'])).toEqual([]);
    expect(searchSettings('  ', sections)).toEqual([]);
    expect(searchSettings('proxy model', sections)).toEqual([]);
    expect(searchSettings('MCP 开关', sections)[0].tab).toBe('mcpServers');
  });

  it('keeps the normal navigation until a query is entered', () => {
    const html = renderToStaticMarkup(
      <SettingsSearch entries={[]} onSelect={vi.fn()}>
        导航
      </SettingsSearch>,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('导航');
  });

  it('waits for a row, focuses without clicking and removes its highlight on cleanup', () => {
    let check = () => {};
    const observer = { observe: vi.fn(), disconnect: vi.fn() };
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(cb: () => void) {
          check = cb;
        }
        observe = observer.observe;
        disconnect = observer.disconnect;
      },
    );
    vi.stubGlobal('window', { setTimeout, clearTimeout, matchMedia: () => ({ matches: true }) });
    vi.stubGlobal('document', new EventTarget());
    const focus = vi.fn();
    const help = vi.fn();
    const controls = { querySelector: () => ({ focus }) };
    const row = {
      querySelector: (selector: string) => (selector === ':scope > .setting-row-control' ? controls : { focus: help }),
      dataset: {},
      scrollIntoView: vi.fn(),
    };
    let ready = false;
    const root = { querySelector: (selector: string) => (ready && selector.includes('theme') ? row : null) };
    const cleanup = revealSetting(root as unknown as HTMLElement, searchSettings('theme', sections)[0]);
    expect(observer.observe).toHaveBeenCalledOnce();
    ready = true;
    check();
    expect(row.dataset).toEqual({ settingHighlight: 'true' });
    expect(row.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'instant' }));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(help).not.toHaveBeenCalled();
    cleanup();
    expect(row.dataset).toEqual({});
  });
});

describe('主题设置', () => {
  it('exposes the theme anchor and all registered theme previews', () => {
    setConfigWebThemeHost({ get: () => 'latte', set: vi.fn(), subscribe: () => vi.fn() });
    const html = renderToStaticMarkup(<AppearancePage />);
    expect(html).toContain('data-setting="theme"');
    expect(html).toContain('theme-card-grid');
    for (const { value } of THEME_OPTIONS) expect(html).toContain(`data-theme-value="${value}"`);
  });
});
