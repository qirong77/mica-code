import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArcoProvider } from '@mica-config-ui/web';
import { Launcher, TabStrip, Welcome, beyondDragThreshold, cycleTab, faviconSources, iconToRemember, readTabs, resolveIcon, restorePlan, seedAfterPush, siteFavicon, suggestItems, tabCommand, tabLabel } from './desktop.jsx';
import manifest from './plugin.json';

beforeEach(() => vi.stubGlobal('React', React));
afterEach(() => vi.unstubAllGlobals());

it('declares the real backtick shortcut and the tab strip + toolbar inset', () => {
  expect(manifest.desktop.launcher.shortcut).toBe('Command+`');
  // 标签栏 34px + 工具栏 40px：原生网页视图从这两条下面开始（见 desktop.css）。
  expect(manifest.desktop.launcher.webContent).toEqual({ top: 74 });
});

it('renders a clear empty state without native web support', () => {
  const html = renderToStaticMarkup(React.createElement(ArcoProvider, { children: React.createElement(Launcher, { api: { launcher: {} } }) }));
  expect(html).toContain('当前环境不支持原生网页浮窗');
  expect(html).toContain('aria-label="网址"');
  expect(html).toContain('disabled');
});

it('starts with a welcome page and a home control when native web is available', () => {
  const method = () => {};
  const web = { state: method, navigate: method, home: method, back: method, forward: method, reload: method, subscribe: method, openTab: method, selectTab: method, closeTab: method, favicon: method };
  const html = renderToStaticMarkup(React.createElement(ArcoProvider, { children: React.createElement(Launcher, { api: { launcher: { web } } }) }));
  expect(html).toContain('欢迎使用 Floating Window');
  expect(html).toContain('还没有最近访问的站点');
  expect(html).toContain('aria-label="欢迎页"');
  expect(html).toContain('aria-label="新建标签页"');
});

it('renders recent sites and opens the clicked origin', () => {
  const onOpen = vi.fn();
  const onToggle = vi.fn();
  const tree = Welcome({ favorites: ['https://a.example/'] as any, recent: ['https://a.example/', 'http://b.example:3000/'] as any, onOpen: onOpen as any, onToggle: onToggle as any });
  const html = renderToStaticMarkup(tree);
  expect(html).toContain('收藏');
  // 页面只允许 data: 图片，远端图标必须由外壳取回后内联；取到之前是通用地球图标。
  expect(html).toContain('floatingwindow-site-icon');
  expect(html).not.toContain('<img');
  expect(html).toContain('https://a.example/');
  expect(html).toContain('http://b.example:3000/');
  const inner = tree.props.children;
  const siteList = React.Children.toArray(inner.props.children).filter((item: any) => item?.props?.className === 'floatingwindow-sites').at(-1) as any;
  const entries = React.Children.toArray(siteList.props.children) as any[];
  const secondEntry = entries[1].type(entries[1].props) as any;
  secondEntry.props.children[0].props.onClick();
  expect(onOpen).toHaveBeenCalledWith('http://b.example:3000/');
});

it('tries the stored icon first and falls back to the site root', () => {
  expect(faviconSources('https://a.example/deep/page', 'https://cdn.example/icon.svg')).toEqual([
    'https://cdn.example/icon.svg',
    'https://a.example/favicon.ico',
  ]);
  expect(faviconSources('https://a.example/', '')).toEqual(['https://a.example/favicon.ico']);
  expect(faviconSources('not a url', '')).toEqual([]);
});

it('looks an address icon up by its site', () => {
  const favicons = { 'https://a.example': 'https://cdn.example/icon.svg' };
  expect(siteFavicon(favicons, 'https://a.example/deep/page?q=1')).toBe('https://cdn.example/icon.svg');
  expect(siteFavicon(favicons, 'https://b.example/')).toBe('');
  expect(siteFavicon(undefined, 'https://a.example/')).toBe('');
  expect(siteFavicon(favicons, 'not a url')).toBe('');
});

it('replaces the typed address when the site redirects, but only for that navigation', () => {
  const typed = { url: 'https://typed.example/a', from: 'https://before.example/' };
  // 跳转落地：最终地址顶掉回车时记下的那一条。
  expect(seedAfterPush(typed, 'https://www.final.example/a', true)).toEqual({ replaces: 'https://typed.example/a', seed: null });
  // 还没落地时推来的旧页面地址不是跳转结果，种子留着等真正的那一次。
  expect(seedAfterPush(typed, 'https://before.example/', true)).toEqual({ replaces: '', seed: typed });
  expect(seedAfterPush(typed, 'https://typed.example/a', true)).toEqual({ replaces: '', seed: typed });
  // 这次导航已经结束：之后点链接进的是另一个页面，不能顶掉它。
  expect(seedAfterPush(typed, 'https://typed.example/a', false)).toEqual({ replaces: '', seed: null });
  expect(seedAfterPush(null, 'https://x.example/', true)).toEqual({ replaces: '', seed: null });
});

it('keeps the first icon the host can materialize and skips the rest', async () => {
  const asked: string[] = [];
  const loaded = await resolveIcon(
    ['https://cdn.example/icon.svg', 'https://a.example/favicon.ico'],
    async (url: string) => {
      asked.push(url);
      return url.includes('/favicon.ico') ? 'data:image/png;base64,AQ==' : '';
    },
  );
  expect(loaded).toBe('data:image/png;base64,AQ==');
  expect(asked).toEqual(['https://cdn.example/icon.svg', 'https://a.example/favicon.ico']);
  expect(await resolveIcon(['https://a.example/favicon.ico'], (async () => { throw new Error('离线'); }) as any)).toBe('');
  expect(await resolveIcon(['https://a.example/favicon.ico'], undefined as any)).toBe('');
});

it('keeps the icon an address announced when a later state carries none', () => {
  const seen = new Map([['https://qirong77.com/zencode/?problem=playground', 'https://qirong77.com/zencode/favicon.svg?v=zencode-fold']]);
  // 这一条推送没有图标（单页应用在自己内部导航），记账时要把此前看到的那张带上。
  expect(iconToRemember('', 'https://qirong77.com/zencode/?problem=playground', seen))
    .toBe('https://qirong77.com/zencode/favicon.svg?v=zencode-fold');
  // 推送自己带图标时以它为准，换版本能立刻更新。
  expect(iconToRemember('https://cdn.example/new.svg', 'https://qirong77.com/zencode/?problem=playground', seen))
    .toBe('https://cdn.example/new.svg');
  // 没见过的地址、没有记录时都只能是空，不能凭空造图标。
  expect(iconToRemember('', 'https://other.example/', seen)).toBe('');
  expect(iconToRemember(undefined as any, 'https://qirong77.com/zencode/?problem=playground', null as any)).toBe('');
});

it('lists recent addresses in the address bar, filtered by what is typed', () => {
  const recent = ['https://a.example/deep/page', 'http://b.example:3000/x', 'not a url', ''];
  // 没在编辑：输入框里是当前页地址，拿它筛等于只剩一条，所以列出全部最近访问。
  expect(suggestItems(recent, '')).toEqual([
    { url: 'https://a.example/deep/page' },
    { url: 'http://b.example:3000/x' },
  ]);
  expect(suggestItems(recent, 'B.EXAMPLE')).toEqual([{ url: 'http://b.example:3000/x' }]);
  expect(suggestItems(recent, 'nope')).toEqual([]);
  // 下拉只做快速回到刚才那一页，条数有上限。
  expect(suggestItems(recent, '', 1)).toEqual([{ url: 'https://a.example/deep/page' }]);
  expect(suggestItems(null as any, '')).toEqual([]);
});

it('renders a starred toolbar action for the current site', () => {
  const method = () => {};
  const web = { state: method, navigate: method, home: method, back: method, forward: method, reload: method, subscribe: method, openTab: method, selectTab: method, closeTab: method, favicon: method };
  const html = renderToStaticMarkup(React.createElement(ArcoProvider, { children: React.createElement(Launcher, { api: { launcher: { web } } }) }));
  expect(html).toContain('aria-label="收藏"');
  expect(html).toContain('floatingwindow-address-wrap');
  expect(html).toContain('floatingwindow-address-favorite');
  // 拖窗口靠标签栏（按住标签就能拖），工具栏不再留一颗专门的拖动按钮。
  expect(html).not.toContain('aria-label="拖动窗口"');
  // 顶栏要有刷新：欢迎页没有网页可刷，按钮在场但禁用。
  expect(html).toContain('aria-label="刷新"');
  expect(html).toMatch(/aria-label="刷新"[^>]*disabled/);
  expect(html).not.toContain('aria-label="关闭"');
});

it('draws one tab per page with its own icon, title and close action', () => {
  const closed: string[] = [];
  const selected: string[] = [];
  const tabs = [
    { id: 'tab-1', url: 'https://a.example/deep/page', home: false, title: 'A 站首页', loading: false },
    { id: 'tab-2', url: '', home: true, title: '', loading: false },
    { id: 'tab-3', url: 'https://b.example:3000/x', home: false, title: '', loading: true },
  ];
  const html = renderToStaticMarkup(React.createElement(TabStrip, {
    tabs: tabs as any,
    activeId: 'tab-2',
    available: true,
    onSelect: (id: string) => selected.push(id),
    onClose: (id: string) => closed.push(id),
    onNew: () => {},
  } as any));
  expect(html).toContain('role="tablist"');
  expect(html).toContain('A 站首页');
  // 没有标题的页面退回到站点名；空白标签页叫「新标签页」。
  expect(html).toContain('b.example');
  expect(html).toContain('新标签页');
  expect(html.match(/aria-label="关闭标签页"/g)).toHaveLength(3);
  expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  // 新建按钮紧跟在最后一个标签页后面（右边剩下的空白才是拖动区），不飘到整条标签栏的最右端。
  expect(html.indexOf('aria-label="新建标签页"')).toBeGreaterThan(html.lastIndexOf('floatingwindow-tab-close'));
});

it('only calls a window drag once the pointer really moved', () => {
  // 手抖一两个像素还是一次点击：不能把窗口挪走，也不能吞掉切换标签页。
  expect(beyondDragThreshold({ x: 10, y: 10 }, { x: 11, y: 11 })).toBe(false);
  expect(beyondDragThreshold({ x: 10, y: 10 }, { x: 14, y: 10 })).toBe(true);
  expect(beyondDragThreshold({ x: 10, y: 10 }, { x: 10, y: 6 })).toBe(true);
  expect(beyondDragThreshold(null as any, { x: 10, y: 10 })).toBe(false);
  expect(beyondDragThreshold({ x: 10, y: 10 }, null as any)).toBe(false);
});

it('names a tab by its title, its site, or the new-tab page', () => {
  expect(tabLabel({ id: 'a', url: 'https://www.example.com/x', title: ' 标题 ', home: false } as any)).toBe('标题');
  expect(tabLabel({ id: 'a', url: 'https://www.example.com/x', title: '', home: false } as any)).toBe('example.com');
  expect(tabLabel({ id: 'a', url: '', home: true } as any)).toBe('新标签页');
  expect(tabLabel(null as any)).toBe('新标签页');
});

it('reads tabs from the host state and falls back when it is malformed', () => {
  const state = readTabs({ activeId: 'tab-2', tabs: [{ id: 'tab-1', url: 'https://a.example/' }, { id: 'tab-2', url: '' }] });
  expect(state.tabs.map((tab: any) => tab.id)).toEqual(['tab-1', 'tab-2']);
  expect(state.active?.id).toBe('tab-2');
  // 外壳推了个不认识的东西（旧版本、坏帧）时不能凭空造标签页。
  expect(readTabs(null)).toEqual({ tabs: [], active: null, activeId: '' });
  expect(readTabs({ tabs: [{ nope: true }, null] } as any)).toEqual({ tabs: [], active: null, activeId: '' });
  // 说不清哪一页在前时落到第一页，界面上总得有一页。
  expect(readTabs({ activeId: 'gone', tabs: [{ id: 'tab-1', url: '' }] } as any).activeId).toBe('tab-1');
});

it('cycles through tabs and wraps around', () => {
  const tabs = [{ id: 'tab-1' }, { id: 'tab-2' }, { id: 'tab-3' }];
  expect(cycleTab(tabs as any, 'tab-1', 1)).toBe('tab-2');
  expect(cycleTab(tabs as any, 'tab-3', 1)).toBe('tab-1');
  expect(cycleTab(tabs as any, 'tab-1', -1)).toBe('tab-3');
  expect(cycleTab(tabs as any, 'gone', 1)).toBe('tab-1');
  expect(cycleTab([] as any, 'tab-1', 1)).toBe('');
});

it('maps browser-style keys to tab commands without stealing ⌘W', () => {
  const tabs = [{ id: 'tab-1' }, { id: 'tab-2' }, { id: 'tab-3' }];
  expect(tabCommand({ key: 't', meta: true }, tabs as any)).toEqual({ type: 'new' });
  expect(tabCommand({ key: 'T', meta: true }, tabs as any)).toEqual({ type: 'new' });
  expect(tabCommand({ key: 't', control: true }, tabs as any)).toEqual({ type: 'new' });
  expect(tabCommand({ key: 'l', meta: true }, tabs as any)).toEqual({ type: 'address' });
  expect(tabCommand({ key: '2', meta: true }, tabs as any)).toEqual({ type: 'select', id: 'tab-2' });
  // ⌘9 落在最后一个标签页上，和浏览器一致；⌘4 没有第四页就什么都不做。
  expect(tabCommand({ key: '9', meta: true }, tabs as any)).toEqual({ type: 'select', id: 'tab-3' });
  expect(tabCommand({ key: '4', meta: true }, tabs as any)).toBeNull();
  expect(tabCommand({ key: 'Tab', control: true }, tabs as any)).toEqual({ type: 'next' });
  expect(tabCommand({ key: 'Tab', control: true, shift: true }, tabs as any)).toEqual({ type: 'prev' });
  // ⌘W 交给默认菜单的「关闭窗口」，这里不抢；普通输入也不认。
  expect(tabCommand({ key: 'w', meta: true }, tabs as any)).toBeNull();
  expect(tabCommand({ key: 'a' }, tabs as any)).toBeNull();
  expect(tabCommand(null, tabs as any)).toBeNull();
});

it('restores the saved tab strip only onto a single blank tab', () => {
  const saved = { urls: ['https://a.example/', '', 'https://b.example/deep'], active: 2 };
  expect(restorePlan(saved, [{ id: 'tab-1', home: true }])).toEqual({ urls: saved.urls, active: 2 });
  // 越界的当前页落到最后一页；说不清就用第一页。
  expect(restorePlan({ urls: ['https://a.example/'], active: 9 }, [{ id: 'tab-1', home: true }])).toEqual({ urls: ['https://a.example/'], active: 0 });
  expect(restorePlan({ urls: ['https://a.example/'] }, [{ id: 'tab-1', home: true }])?.active).toBe(0);
  // 已经有页面、或者不止一页时什么都不做：刷新页面不能把正在用的标签页叠一遍。
  expect(restorePlan(saved, [{ id: 'tab-1', home: false, url: 'https://c.example/' }])).toBeNull();
  expect(restorePlan(saved, [{ id: 'tab-1', home: true }, { id: 'tab-2', home: false }])).toBeNull();
  expect(restorePlan(saved, [])).toBeNull();
  // 没记录、记录写坏了都当作没有。
  expect(restorePlan({ urls: [] }, [{ id: 'tab-1', home: true }])).toBeNull();
  expect(restorePlan(null, [{ id: 'tab-1', home: true }])).toBeNull();
  expect(restorePlan({ urls: [null, 'https://a.example/', 3] } as any, [{ id: 'tab-1', home: true }])).toEqual({ urls: ['https://a.example/'], active: 0 });
});
