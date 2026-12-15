import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Globe, House, Plus, RotateCw, Star, X } from 'lucide-react';
import { ArcoAction, Input } from '@mica-config-ui/web';
import { compactUrl, filterRecent, isRecentUrl, moveHighlight } from '@packages/mica-web-shared/index.js';
import { normalizeAddress, persistableAddress, persistableOrigin } from './address.js';
import './desktop.css';

function check(result) {
  if (result === false || result?.ok === false) throw new Error(result?.error || '操作未完成');
  return result;
}
function message(error) { return error instanceof Error ? error.message : String(error); }

/** 地址栏下拉默认列几条：再多就要滚动了，这里只做「快速回到刚才那个页面」。 */
const SUGGEST_LIMIT = 6;

/** 标签页列表变更后多久落盘：切页/关页很密，攒一下只写最后一次。 */
const TABS_SAVE_DELAY_MS = 800;

/** 网页能力一项都不能少：外壳旧到没有标签页时，界面按「不支持」处理而不是半残。 */
const WEB_METHODS = ['state', 'navigate', 'home', 'back', 'forward', 'reload', 'subscribe', 'openTab', 'selectTab', 'closeTab', 'favicon'];

/** 按在标签上走开这么多像素才算拖动窗口：手抖不该把窗口挪开、也不该吞掉一次点击。 */
const DRAG_THRESHOLD_PX = 4;

/** 窗口刚被拖过：松开鼠标时浏览器还会补一次 `click`，那一下不是点标签页。 */
const DRAG_CLICK_SUPPRESS_MS = 300;

/**
 * 标签栏拖动窗口：按下标签、走开几像素就开始拖，窗口跟着系统光标走（见 `launcher.drag`）。
 * 拖完松开，浏览器还会给这个标签补一次 `click`——那一下不能顺带切标签页。
 */
export function beyondDragThreshold(from, to, threshold = DRAG_THRESHOLD_PX) {
  if (!from || !to) return false;
  const dx = (Number(to.x) || 0) - (Number(from.x) || 0);
  const dy = (Number(to.y) || 0) - (Number(from.y) || 0);
  return dx * dx + dy * dy >= threshold * threshold;
}

/**
 * 地址栏下拉要画的行。最近访问在插件数据里是一串完整地址（没有标题），先补成
 * `{ url }` 再交给共用的筛选逻辑——与受控浏览器顶栏是同一套匹配与按键规则。
 */
export function suggestItems(recent, query, limit = SUGGEST_LIMIT) {
  const items = (Array.isArray(recent) ? recent : [])
    .filter((url) => isRecentUrl(url))
    .map((url) => ({ url }));
  return filterRecent(items, query).slice(0, Math.max(0, limit));
}

export function faviconSources(url, faviconUrl) {
  const sources = [];
  if (typeof faviconUrl === 'string' && faviconUrl) sources.push(faviconUrl);
  try { sources.push(`${new URL(url).origin}/favicon.ico`); } catch { /* fallback icon below */ }
  return [...new Set(sources)];
}

/** First candidate the host can materialize wins; failures and misses fall through. */
export async function resolveIcon(sources, loadIcon) {
  if (typeof loadIcon !== 'function') return '';
  for (const candidate of sources) {
    let dataUrl = '';
    try { dataUrl = await loadIcon(candidate); } catch { dataUrl = ''; }
    if (typeof dataUrl === 'string' && dataUrl) return dataUrl;
  }
  return '';
}

/**
 * The launcher page is served under `img-src 'self' data: file:`, so a remote icon
 * URL never draws here: it is fetched and inlined by the host (`web.favicon`) and
 * only the resulting `data:` URL is rendered. Until an icon resolves — and for sites
 * that have none — the generic globe stays, so a missing icon never leaves a hole.
 */
export function SiteIcon({ url, faviconUrl, loadIcon = null }) {
  const sources = faviconSources(url, faviconUrl);
  const [source, setSource] = useState('');
  const key = sources.join('\n');
  useEffect(() => {
    setSource('');
    if (typeof loadIcon !== 'function') return undefined;
    let live = true;
    void (async () => {
      const dataUrl = await resolveIcon(sources, loadIcon);
      if (live && dataUrl) setSource(dataUrl);
    })();
    return () => { live = false; };
    // `key` is the candidate list itself; the array identity changes on every render.
  }, [key, loadIcon]);
  if (!source) return <Globe className="floatingwindow-site-icon" size={16} aria-hidden="true" />;
  return <img className="floatingwindow-site-icon" src={source} alt="" />;
}

/**
 * An address typed on Enter is recorded right away; when the site redirects, the
 * final address must replace that entry instead of sitting next to it. The seed only
 * covers the one navigation it was made for: a page reached by clicking a link later
 * is a visit of its own and must not drop what came before it, so a push carrying the
 * page the open started from — or a navigation that already settled — ends it.
 */
export function seedAfterPush(seed, url, loading) {
  if (!seed || !url) return { replaces: '', seed };
  if (url !== seed.url && url !== seed.from) return { replaces: seed.url, seed: null };
  if (url === seed.url && !loading) return { replaces: '', seed: null };
  return { replaces: '', seed };
}

/** Icons are stored per site: every page of a site shares the icon of its origin. */
export function siteFavicon(favicons, url) {
  const origin = persistableOrigin(url);
  return (origin && favicons && favicons[origin]) || '';
}

/**
 * The icon to store for an address. A push that carries one always wins; otherwise
 * the icon this address announced earlier is used, because a page announces its icon
 * once and later states for the same address may arrive without it (a single-page
 * app navigating within itself, a reload that keeps the icon).
 */
export function iconToRemember(faviconUrl, url, seen) {
  if (typeof faviconUrl === 'string' && faviconUrl) return faviconUrl;
  const known = url && seen && typeof seen.get === 'function' ? seen.get(url) : '';
  return typeof known === 'string' ? known : '';
}

/**
 * 外壳推来的状态只认一种形态：`{ tabs, activeId }`。别的一律当作「没有标签页」——
 * 旧外壳、半帧坏数据都不该让整排标签页变成假的。
 */
export function readTabs(state) {
  const tabs = Array.isArray(state?.tabs)
    ? state.tabs.filter((tab) => tab && typeof tab.id === 'string' && tab.id)
    : [];
  const wanted = typeof state?.activeId === 'string' ? state.activeId : '';
  const active = tabs.find((tab) => tab.id === wanted) || tabs[0] || null;
  return { tabs, active, activeId: active ? active.id : '' };
}

/** 标签页上写什么：页面标题优先，没有标题就退回到站点名。 */
export function tabLabel(tab) {
  if (!tab || tab.home || !tab.url) return '新标签页';
  const title = typeof tab.title === 'string' ? tab.title.trim() : '';
  if (title) return title;
  try { return new URL(tab.url).hostname.replace(/^www\./u, ''); } catch { return compactUrl(tab.url); }
}

/** 按下 Ctrl+Tab / 循环切换时下一个该是谁；绕回开头而不是停在最后一页。 */
export function cycleTab(tabs, activeId, step) {
  const list = Array.isArray(tabs) ? tabs : [];
  if (!list.length) return '';
  const index = list.findIndex((tab) => tab.id === activeId);
  if (index < 0) return list[0].id;
  const next = (index + step + list.length) % list.length;
  return list[next].id;
}

/**
 * 要不要把上次那排标签页接回来。只在「眼前就是一个空白标签页」时恢复：页面自己刷新
 * （开发预览、⌘R）或用户已经开着页面时再恢复，只会把同一批标签页叠一遍。
 */
export function restorePlan(saved, tabs) {
  const list = Array.isArray(tabs) ? tabs : [];
  const urls = Array.isArray(saved?.urls) ? saved.urls.filter((url) => typeof url === 'string') : [];
  if (list.length !== 1 || !list[0].home || !urls.length) return null;
  const active = Number.isInteger(saved?.active) ? saved.active : 0;
  return { urls, active: Math.min(Math.max(active, 0), urls.length - 1) };
}

/**
 * 键盘命令：⌘T 新标签页、⌘L 地址栏、⌘1–9 切标签页（⌘9 是最后一个）、Ctrl+Tab 循环。
 *
 * ⌘W 不在这里：Electron 默认菜单的「关闭窗口」先拿到它，撞上去只会把整扇浮窗收起来，
 * 用户看到的是窗口没了、标签页还在。关标签页用 × 或中键。
 */
export function tabCommand(input, tabs) {
  if (!input) return null;
  const key = typeof input.key === 'string' ? input.key : '';
  const control = input.control === true;
  const meta = input.meta === true;
  if (key === 'Tab' && control && !meta && !input.alt) return { type: input.shift ? 'prev' : 'next' };
  if (!(meta || control) || input.shift || input.alt) return null;
  const lower = key.toLowerCase();
  if (lower === 't') return { type: 'new' };
  if (lower === 'l') return { type: 'address' };
  if (!/^[1-9]$/u.test(key) || !Array.isArray(tabs) || !tabs.length) return null;
  // ⌘9 与浏览器一致：跳到最后一个标签页。
  const index = key === '9' ? tabs.length - 1 : Number(key) - 1;
  if (index >= tabs.length) return null;
  return { type: 'select', id: tabs[index].id };
}

function SiteEntry({ url, favicons, favorite, onOpen, onToggle, loadIcon }) {
  const faviconUrl = siteFavicon(favicons, url);
  return <div className="floatingwindow-site">
    <button type="button" className="floatingwindow-site-open" title={url} onClick={() => onOpen(url)}>
      <SiteIcon url={url} faviconUrl={faviconUrl} loadIcon={loadIcon} />
      <span>{url}</span>
      <ArrowRight size={14} aria-hidden="true" />
    </button>
    <ArcoAction iconOnly className="floatingwindow-site-star" title={favorite ? '取消收藏' : '收藏'} aria-label={favorite ? '取消收藏' : '收藏'} onClick={() => onToggle(url, !favorite)}>
      <Star size={15} fill={favorite ? 'currentColor' : 'none'} />
    </ArcoAction>
  </div>;
}

export function Welcome({ favorites = [], recent = [], favicons = {}, onOpen, onToggle, loadIcon = null }) {
  return <main className="floatingwindow-home">
    <div className="floatingwindow-home-inner">
      <div className="floatingwindow-home-icon" aria-hidden="true"><Globe size={22} /></div>
      <h1>欢迎使用 Floating Window</h1>
      <p>在上方输入网址，或从最近访问的站点快速打开。</p>
      <h2>收藏</h2>
      {favorites.length ? <div className="floatingwindow-sites">{favorites.map((url) => <SiteEntry key={url} url={url} favicons={favicons} favorite onOpen={onOpen} onToggle={onToggle} loadIcon={loadIcon} />)}</div> : <p className="floatingwindow-empty">还没有收藏的站点</p>}
      <h2>最近访问</h2>
      {recent.length ? <div className="floatingwindow-sites">{recent.map((url) => <SiteEntry key={url} url={url} favicons={favicons} favorite={favorites.includes(url)} onOpen={onOpen} onToggle={onToggle} loadIcon={loadIcon} />)}</div> : <p className="floatingwindow-empty">还没有最近访问的站点</p>}
    </div>
  </main>;
}

export function TabStrip({ tabs = [], activeId = '', onSelect, onClose, onNew, onWindowDrag = null, available, loadIcon = null }) {
  // 一次拖动 = 一次按下：`started` 之前都还可能是普通点击。
  const drag = useRef(null);
  const draggedAt = useRef(0);

  const stopDrag = useCallback(() => {
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    window.removeEventListener('mousemove', session.move);
    window.removeEventListener('mouseup', session.up);
    if (!session.started) return;
    // 真的拖过窗口：松开那一下的 `click` 不算点标签页。
    draggedAt.current = Date.now();
    onWindowDrag?.(false);
  }, [onWindowDrag]);

  // 标签栏卸载（窗口收起、插件停用）时别把外壳留在「正在拖」的状态里。
  useEffect(() => stopDrag, [stopDrag]);

  const startDrag = (event) => {
    if (event.button !== 0 || typeof onWindowDrag !== 'function') return;
    // 新的一次按下意味着紧接着的那次 click 是真正的点击。
    stopDrag();
    draggedAt.current = 0;
    const from = { x: event.clientX, y: event.clientY };
    const session = { started: false };
    session.move = (moveEvent) => {
      if (session.started) return;
      if (!beyondDragThreshold(from, { x: moveEvent.clientX, y: moveEvent.clientY })) return;
      session.started = true;
      onWindowDrag(true);
    };
    session.up = () => stopDrag();
    drag.current = session;
    window.addEventListener('mousemove', session.move);
    window.addEventListener('mouseup', session.up);
  };

  const selectTab = (id) => {
    if (Date.now() - draggedAt.current < DRAG_CLICK_SUPPRESS_MS) { draggedAt.current = 0; return; }
    onSelect(id);
  };

  return <div className="floatingwindow-tabs" role="tablist" aria-label="标签页">
    <div className="floatingwindow-tabs-scroll">
      {tabs.map((tab) => {
        const selected = tab.id === activeId;
        return <div key={tab.id} className={selected ? 'floatingwindow-tab active' : 'floatingwindow-tab'}>
          <button type="button" role="tab" aria-selected={selected} className="floatingwindow-tab-main"
            title={tab.error ? `${tab.error}${tab.url ? ` · ${tab.url}` : ''}` : tab.url || '新标签页'}
            // 按住标签拖走 = 拖整扇浮窗（像浏览器那样）；不移动就是一次点击，切到这一页。
            onMouseDown={startDrag}
            onClick={() => selectTab(tab.id)}
            // 中键点标签页 = 关掉它，和浏览器一样。
            onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(tab.id); } }}>
            <SiteIcon url={tab.url} faviconUrl={tab.faviconUrl || ''} loadIcon={loadIcon} />
            <span className={['floatingwindow-tab-title', tab.loading ? 'loading' : '', tab.error ? 'error' : ''].filter(Boolean).join(' ')}>{tabLabel(tab)}</span>
          </button>
          <ArcoAction iconOnly className="floatingwindow-tab-close" title="关闭标签页" aria-label="关闭标签页" onClick={() => onClose(tab.id)}><X size={12} /></ArcoAction>
        </div>;
      })}
    </div>
    {/* 新建按钮紧跟在最后一个标签页后面（浏览器就是这么放的），右边剩下的空白留给拖动窗口。 */}
    <ArcoAction iconOnly className="floatingwindow-tab-new" title="新建标签页" aria-label="新建标签页" disabled={!available} onClick={() => onNew()}><Plus size={14} /></ArcoAction>
  </div>;
}

export function Launcher({ api }) {
  const launcher = api?.launcher;
  const web = launcher?.web;
  // 外壳是标签页的事实来源：这里只保存它推来的那一份，界面上不另存一份列表。
  const [state, setState] = useState({ tabs: [], activeId: '' });
  const view = readTabs(state);
  const { tabs } = view;
  const active = view.active;
  const home = !active || active.home;
  // 要记下来的那排标签页（空白标签页记成空串），以及它的内容签名：数组每次渲染都是新的，
  // 按内容判断要不要重写磁盘上的记录。
  const openUrls = tabs.map((tab) => (tab.home ? '' : tab.url || ''));
  const tabsSignature = `${openUrls.join('\n')}|${view.activeId}`;
  const [address, setAddress] = useState('');
  // 地址栏的最近访问下拉：打开时把网页视图临时让出来（web.cover），页面在它上面画列表
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState(-1);
  const [recent, setRecent] = useState([]);
  const [favorites, setFavorites] = useState([]);
  const [favicons, setFavicons] = useState({});
  const [error, setError] = useState('');
  const [saveNotice, setSaveNotice] = useState('');
  const [status, setStatus] = useState(null);
  // 上次那排标签页接回来之前不能往磁盘写：否则一个空白标签页会先把记录擦掉。
  const [restored, setRestored] = useState(false);
  const available = status?.native !== false && !!web && WEB_METHODS.every((key) => typeof web[key] === 'function');
  const dirty = useRef(false);
  const latest = useRef('');
  const editVersion = useRef(0);
  const mounted = useRef(false);
  const saveTimer = useRef(null);
  const lastQueued = useRef(null);
  const opened = useRef(null);
  const version = useRef(0);
  const recentVersion = useRef(0);
  const iconCache = useRef(new Map());
  const seenIcons = useRef(new Map());
  // 每个标签页最近一次见到的地址：只有活动标签页的地址变了才算一次新访问，切页不算。
  const lastUrls = useRef(new Map());
  const stateRef = useRef({ tabs: [], activeId: '' });
  const addressRef = useRef(null);
  const restoreDecided = useRef(false);
  // 下拉开着时网页视图要让位（它是原生子视图，永远盖在页面上）。记下此刻是否已经让出，
  // 免得每次重渲染都调一次 `web.cover`，也免得关掉时误把别处让出的视图挂回来。
  const coverHeld = useRef(false);

  /**
   * 下拉里列哪些地址：没在编辑时列全部最近访问（这时输入框显示的是当前页地址，
   * 拿它去筛等于只剩一条），开始输入后按输入筛。
   */
  const suggestions = suggestItems(recent, dirty.current ? address : '');
  const suggestVisible = suggestOpen && suggestions.length > 0;

  /**
   * Load one site's stored collections. Every path that shows the welcome page goes
   * through here — first mount, coming back home, window focus — so a list can never
   * stay stuck at whatever it looked like when the page was first opened.
   */
  const loadSites = useCallback(async () => {
    if (!launcher?.request) return;
    const currentVersion = ++recentVersion.current;
    try {
      const result = check(await launcher.request('recent'));
      if (!mounted.current || currentVersion !== recentVersion.current) return;
      setRecent(Array.isArray(result?.urls) ? result.urls : []);
      setFavorites(Array.isArray(result?.favorites) ? result.favorites : []);
      setFavicons(result?.favicons && typeof result.favicons === 'object' ? result.favicons : {});
      setSaveNotice('');
    } catch (cause) {
      if (mounted.current && currentVersion === recentVersion.current) setSaveNotice(`无法读取最近地址：${message(cause)}`);
    }
  }, [launcher]);

  const closeSuggest = useCallback(() => {
    setSuggestOpen(false);
    setSuggestIndex(-1);
  }, []);

  /**
   * 打开最近访问下拉。列表原来只在欢迎页读过，这里再读一遍：正浏览着网页时点地址栏，
   * 看到的必须是此刻的最近访问，而不是切到网页之前那一份。
   */
  const openSuggest = useCallback(() => {
    if (!available) return;
    setSuggestIndex(-1);
    setSuggestOpen(true);
    void loadSites();
  }, [available, loadSites]);

  /**
   * 让网页视图临时让出 / 回来。让出的只是那块原生视图，页面本身没换：回来时不会重新
   * 加载，滚动位置与登录态都还在（见外壳的 `web.cover`）。
   */
  const setCover = useCallback((next) => {
    if (typeof web?.cover !== 'function') return;
    if (coverHeld.current === next) return;
    coverHeld.current = next;
    void Promise.resolve(web.cover(next)).catch(() => { coverHeld.current = !next; });
  }, [web]);

  useEffect(() => { setCover(suggestVisible); }, [setCover, suggestVisible]);
  useEffect(() => () => { setCover(false); }, [setCover]);

  // 窗口被隐藏（Esc / 快捷键）时页面收不到键盘事件：下拉得自己合上，否则网页回来时
  // 还停在「让位」状态，看起来像页面丢了。
  // 同时让地址栏失焦：窗口再浮出来时 Chromium 会把焦点还给上次聚焦的元素，
  // 地址栏不该自己重新聚焦、把最近访问又弹出来。
  useEffect(() => {
    const dropAddressFocus = () => {
      closeSuggest();
      const dom = addressRef.current?.dom;
      if (dom && document.activeElement === dom && typeof dom.blur === 'function') dom.blur();
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') dropAddressFocus(); };
    const onWindowBlur = () => { dropAddressFocus(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [closeSuggest]);

  /**
   * Record a site and adopt the list the backend returns. The debounced push path
   * and the explicit "the user asked for this address" path share it, so opening an
   * address never depends on a later state push arriving.
   */
  const rememberSite = useCallback(async (url, faviconUrl = '', replaces = '') => {
    if (!launcher?.request) return;
    try {
      const result = check(await launcher.request('remember', { url, faviconUrl, replaces }));
      if (!mounted.current) return;
      recentVersion.current += 1;
      if (Array.isArray(result?.urls)) setRecent(result.urls);
      if (result?.favicons && typeof result.favicons === 'object') setFavicons(result.favicons);
      setSaveNotice(result?.saved === false ? '无法保存当前站点地址' : '');
    } catch (cause) {
      if (mounted.current) setSaveNotice(`无法保存最近地址：${message(cause)}`);
    }
  }, [launcher]);

  /** Icons reach the page as `data:` URLs; the cache keeps re-renders off the host. */
  const loadIcon = useCallback(async (url) => {
    if (typeof url !== 'string' || !url) return '';
    const cache = iconCache.current;
    if (cache.has(url)) return cache.get(url);
    let dataUrl = '';
    try {
      const result = typeof web?.favicon === 'function' ? await web.favicon(url) : null;
      if (result?.ok === false) dataUrl = '';
      else if (typeof result?.dataUrl === 'string' && result.dataUrl.startsWith('data:image/')) dataUrl = result.dataUrl;
    } catch { dataUrl = ''; }
    if (cache.size >= 200) cache.clear();
    cache.set(url, dataUrl);
    return dataUrl;
  }, [web]);

  useEffect(() => {
    mounted.current = true;
    const readStatus = async () => {
      if (!launcher?.status) return;
      try { const value = check(await launcher.status()); if (mounted.current) setStatus(value); }
      catch (cause) { if (mounted.current) setStatus({ native: true, registered: false, error: message(cause) }); }
    };
    void readStatus();
    window.addEventListener('focus', readStatus);
    return () => { mounted.current = false; window.removeEventListener('focus', readStatus); };
  }, [launcher]);

  useEffect(() => {
    if (!available) return undefined;
    let live = true;
    const apply = (next) => {
      if (!live || !next || typeof next !== 'object') return;
      check(next);
      version.current += 1;
      const previous = readTabs(stateRef.current);
      const incoming = readTabs(next);
      stateRef.current = next;
      setState(next);
      const url = incoming.active ? incoming.active.url : '';
      latest.current = url;
      // 切了标签页：输入框换成新标签页的地址，「这次打开的地址」这条种子也作废——
      // 之后的落地不属于任何一次输入。
      const switched = incoming.activeId !== previous.activeId;
      if (switched) {
        opened.current = null;
        lastQueued.current = null;
        dirty.current = false;
        setAddress(url);
      } else if (!dirty.current) setAddress(url);
      if (!url) lastQueued.current = null;
      const faviconUrl = typeof incoming.active?.faviconUrl === 'string' ? incoming.active.faviconUrl : '';
      // The host announces a page's icon once. A later state for the same address may
      // carry none (a single-page app navigating within itself, a reload that keeps
      // the icon), and remembering then would store nothing — so keep the icon seen
      // for this address and use it whenever that address is recorded.
      if (url && faviconUrl) {
        const seen = seenIcons.current;
        if (seen.size >= 50) seen.clear();
        seen.set(url, faviconUrl);
      }
      // 后台标签页自己的地址变化不算一次访问（用户是在别处操作它），只记下来，
      // 免得切过去时把它当成新的访问重新顶到最近访问。
      const urls = lastUrls.current;
      if (urls.size > 32) urls.clear();
      for (const tab of incoming.tabs) {
        if (tab.id !== incoming.activeId) urls.set(tab.id, tab.url || '');
      }
      // 种子每一帧都要结算：导航落地（`loading: false`）而地址没变时正是它该失效的那一刻，
      // 提前返回会让它活到下一次跳转，把用户真正看过的那一页顶掉。
      const decided = seedAfterPush(opened.current, url, !!incoming.active?.loading);
      opened.current = decided.seed;
      if (!url || !incoming.active || incoming.active.home) return;
      if (urls.get(incoming.activeId) === url) return;
      urls.set(incoming.activeId, url);
      const replaces = decided.replaces;
      if (!lastQueued.current || lastQueued.current.url !== url || lastQueued.current.faviconUrl !== faviconUrl) {
        lastQueued.current = { url, faviconUrl, replaces };
        clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
          if (!live) return;
          void rememberSite(url, iconToRemember(faviconUrl, url, seenIcons.current), replaces);
        }, 400);
      }
    };
    let unsubscribe;
    try { unsubscribe = web.subscribe((next) => { try { apply(next); } catch (cause) { if (live) setError(message(cause)); } }); }
    catch (cause) { setError(`无法订阅网页状态：${message(cause)}`); }
    const startVersion = version.current;
    void (async () => {
      try {
        const current = check(await web.state());
        if (!live) return;
        if (version.current === startVersion) apply(current);
      } catch (cause) { if (live) setError(`无法读取网页状态：${message(cause)}`); }
    })();
    return () => {
      live = false;
      clearTimeout(saveTimer.current);
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [available, launcher, rememberSite, web]);

  useEffect(() => {
    if (!available || !home) return undefined;
    void loadSites();
    // The welcome page can be on screen without a home state push (the native view
    // is hidden either way), so re-read whenever the user comes back to the window.
    const refresh = () => { if (document.visibilityState !== 'hidden') void loadSites(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [available, home, loadSites]);

  /**
   * 上次退出时开着的那排标签页：外壳刚建好第一个空白标签页时接回来。等第一帧状态到达再判断
   * （标签页是外壳的事实，自己猜不出来）；只有「眼前就一个空白标签页」才恢复——页面自己刷新
   * （开发预览、⌘R）时不能把正在用的那排标签页再叠一遍。
   */
  useEffect(() => {
    if (!available || !launcher?.request || !tabs.length) return undefined;
    if (restoreDecided.current) return undefined;
    restoreDecided.current = true;
    void (async () => {
      try {
        if (tabs.length !== 1 || !tabs[0].home) return;
        const saved = check(await launcher.request('tabs'));
        const plan = restorePlan(saved, tabs);
        if (!plan) return;
        const ids = [tabs[0].id];
        // 第一页用眼前这个空白标签页承载，其余各开一页：外壳刚打开的窗口只有一个空页。
        if (plan.urls[0]) check(await web.navigate(plan.urls[0]));
        for (const url of plan.urls.slice(1)) {
          const created = check(await web.openTab(url));
          if (created?.id) ids.push(created.id);
        }
        const target = ids[Math.min(plan.active, ids.length - 1)];
        if (target) check(await web.selectTab(target));
      } catch (cause) {
        if (mounted.current) setSaveNotice(`无法恢复上次的标签页：${message(cause)}`);
      } finally {
        if (mounted.current) setRestored(true);
      }
    })();
    return undefined;
  }, [available, launcher, tabs, web]);

  /**
   * 记下开着的那排标签页，下次唤出时接回来。空白标签页记成空串；只存地址，不存标题，
   * 与最近访问/收藏同一个口径。恢复完成之前不写，否则一个空白标签页会先把记录擦掉。
   */
  useEffect(() => {
    if (!available || !launcher?.request || !restored || !tabs.length) return undefined;
    const activeIndex = Math.max(0, tabs.findIndex((tab) => tab.id === view.activeId));
    const timer = setTimeout(() => {
      void Promise.resolve(launcher.request('saveTabs', { urls: openUrls, active: activeIndex })).catch(() => {});
    }, TABS_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [available, launcher, restored, tabsSignature, view.activeId]);

  const run = useCallback(async (name) => {
    try {
      setError('');
      opened.current = null;
      const startedVersion = editVersion.current;
      check(await web[name]());
      if (name === 'home' && editVersion.current === startedVersion && mounted.current) {
        dirty.current = false;
        setAddress('');
      }
      // Coming home must show the sites visited since the last read, whether or not
      // the host reports the home state (and whatever it reported, an extra read of
      // an in-memory-backed JSON file is cheap).
      if (name === 'home' && mounted.current) void loadSites();
    }
    catch (cause) { if (mounted.current) setError(`操作失败：${message(cause)}`); }
  }, [loadSites, web]);

  const open = async (value) => {
    let submittedVersion;
    try {
      closeSuggest();
      const url = normalizeAddress(value);
      submittedVersion = editVersion.current;
      const startedVersion = version.current;
      dirty.current = false;
      setError('');
      check(await web.navigate(url));
      // Remember the address the user asked for right away: the page may redirect,
      // fail or ignore the load, and a missing/slow state push must not cost the
      // visit its place in 最近访问.
      opened.current = { url, from: latest.current };
      // A page opened again already knows its icon from an earlier visit; reusing it
      // keeps the card's icon even when this load never re-announces one.
      const known = iconToRemember('', url, seenIcons.current);
      lastQueued.current = { url, faviconUrl: known, replaces: '' };
      if (active) lastUrls.current.set(active.id, url);
      void rememberSite(url, known);
      if (editVersion.current === submittedVersion) {
        if (mounted.current && version.current === startedVersion) setAddress(url);
      }
    } catch (cause) {
      if (submittedVersion !== undefined && editVersion.current === submittedVersion) dirty.current = true;
      if (mounted.current) setError(`无法打开：${message(cause)}`);
    }
  };

  const newTab = useCallback(async () => {
    try {
      setError('');
      closeSuggest();
      check(await web.openTab(''));
    } catch (cause) { if (mounted.current) setError(`无法新建标签页：${message(cause)}`); }
  }, [closeSuggest, web]);

  const selectTab = useCallback(async (id) => {
    try {
      setError('');
      closeSuggest();
      check(await web.selectTab(id));
    } catch (cause) { if (mounted.current) setError(`无法切换标签页：${message(cause)}`); }
  }, [closeSuggest, web]);

  const closeTab = useCallback(async (id) => {
    try {
      setError('');
      check(await web.closeTab(id));
    } catch (cause) { if (mounted.current) setError(`无法关闭标签页：${message(cause)}`); }
  }, [web]);

  /**
   * 拖动浮窗：外壳按系统光标跟手，页面只负责开始与结束。没有原生窗口的宿主里没有这个能力，
   * 标签栏就退回「点一下切页」。
   */
  const dragWindow = useCallback((active) => {
    if (typeof launcher?.drag !== 'function') return;
    void Promise.resolve(launcher.drag(active)).catch(() => {});
  }, [launcher]);

  /**
   * 键盘：页面自己有焦点时这里接；网页视图有焦点时外壳把同样的键转过来（`web.onKey`）。
   * 两条路都落到同一组动作上，用户不必先点一下标签栏。
   */
  useEffect(() => {
    if (!available) return undefined;
    const handle = (event) => {
      const current = readTabs(stateRef.current);
      const command = tabCommand(event, current.tabs);
      if (!command) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (command.type === 'new') { void newTab(); return; }
      if (command.type === 'select') { void selectTab(command.id); return; }
      if (command.type === 'next' || command.type === 'prev') {
        const id = cycleTab(current.tabs, current.activeId, command.type === 'next' ? 1 : -1);
        if (id) void selectTab(id);
        return;
      }
      addressRef.current?.focus?.();
      // Arco 的 Input ref 只暴露 focus/blur，真正的 input 元素在 `dom` 上。
      addressRef.current?.dom?.select?.();
      // 只有用户主动按 ⌘L 才展开最近访问；焦点自己回到地址栏（Chromium 恢复上次聚焦
      // 元素）不该把下拉弹出来。
      openSuggest();
    };
    window.addEventListener('keydown', handle);
    let off = null;
    try { off = typeof web.onKey === 'function' ? web.onKey(handle) : null; }
    catch { off = null; }
    return () => {
      window.removeEventListener('keydown', handle);
      if (typeof off === 'function') off();
    };
  }, [available, newTab, openSuggest, selectTab, web]);

  const toggleFavorite = async (value, nextFavorite) => {
    try {
      setError('');
      const result = check(await launcher.request('favorite', { url: value, favorite: nextFavorite }));
      if (Array.isArray(result?.favorites)) setFavorites(result.favorites);
    } catch (cause) { if (mounted.current) setError(`无法保存收藏：${message(cause)}`); }
  };
  const navigate = (event) => { event.preventDefault(); void open(address); };
  const retry = async () => {
    try { check(await launcher.retry()); setStatus(check(await launcher.status())); }
    catch (cause) { setError(`快捷键重试失败：${message(cause)}`); }
  };
  const shortcutNotice = status?.native === false ? '当前环境不支持系统快捷键' : status && !status.registered ? `快捷键注册失败${status.error ? `：${status.error}` : '，可能已被其他应用占用'}` : '';
  const notice = !available ? '当前环境不支持原生网页浮窗，请在 Mica 桌面端打开' : [error || active?.error, shortcutNotice, saveNotice].filter(Boolean).join(' · ') || (active?.loading ? '正在加载…' : '');
  const currentSite = !home ? persistableAddress(active?.url) || '' : '';
  const isFavorite = !!currentSite && favorites.includes(currentSite);
  const back = !!active && !active.home && active.canGoBack === true;
  const forward = !!active && !active.home && active.canGoForward === true;
  return (
    <section className="mica-config-ui floatingwindow" aria-label="浏览器浮窗">
      <TabStrip tabs={tabs} activeId={view.activeId} available={available} loadIcon={loadIcon}
        onSelect={(id) => void selectTab(id)} onClose={(id) => void closeTab(id)} onNew={() => void newTab()} onWindowDrag={dragWindow} />
      <form className="floatingwindow-toolbar" onSubmit={navigate}>
        <ArcoAction iconOnly title="后退" aria-label="后退" disabled={!available || home || !back} onClick={() => void run('back')}><ArrowLeft size={15} /></ArcoAction>
        <ArcoAction iconOnly title="前进" aria-label="前进" disabled={!available || home || !forward} onClick={() => void run('forward')}><ArrowRight size={15} /></ArcoAction>
        <ArcoAction iconOnly title="刷新" aria-label="刷新" disabled={!available || home} onClick={() => void run('reload')}><RotateCw size={15} /></ArcoAction>
        <ArcoAction iconOnly title="欢迎页" aria-label="欢迎页" disabled={!available || home} onClick={() => void run('home')}><House size={15} /></ArcoAction>
        <div className="floatingwindow-address-wrap">
          <Input ref={addressRef} className="floatingwindow-address" aria-label="网址" aria-expanded={suggestVisible} placeholder="输入域名或网址" autoComplete="off" spellCheck={false} disabled={!available} value={address}
            onClick={() => openSuggest()}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (!suggestions.length) return;
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                if (!suggestOpen) setSuggestOpen(true);
                setSuggestIndex((index) => moveHighlight(suggestOpen ? index : -1, suggestions.length, step));
                return;
              }
              if (event.key !== 'Enter') return;
              event.preventDefault();
              // 输入法组字中的回车是「确认候选词」，不是「打开这个地址」。
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              // 高亮的那一行就是回车要打开的那个地址；没有高亮才走输入框里的内容。
              const picked = suggestVisible && suggestIndex >= 0 ? suggestions[suggestIndex] : null;
              void open(picked ? picked.url : address);
            }}
            onBlur={() => { closeSuggest(); if (!dirty.current) setAddress(latest.current); }}
            onChange={(value) => {
              editVersion.current += 1;
              dirty.current = true;
              setAddress(value);
              setSuggestOpen(true);
              setSuggestIndex(-1);
            }} />
          <ArcoAction iconOnly className="floatingwindow-address-favorite" title={isFavorite ? '取消收藏' : '收藏'} aria-label={isFavorite ? '取消收藏' : '收藏'} disabled={!available || home} onClick={() => void toggleFavorite(active?.url, !isFavorite)}><Star size={15} fill={isFavorite ? 'currentColor' : 'none'} /></ArcoAction>
          {suggestVisible ? <div className="floatingwindow-suggest" role="listbox" aria-label="最近访问">
            {suggestions.map((item, index) => <button key={item.url} type="button" role="option" aria-selected={index === suggestIndex}
              className={index === suggestIndex ? 'floatingwindow-suggest-item active' : 'floatingwindow-suggest-item'} title={item.url}
              onMouseEnter={() => setSuggestIndex(index)}
              // 按下就取：输入框不失焦，也就不会先触发一次 blur 把列表收掉。
              onMouseDown={(event) => { event.preventDefault(); void open(item.url); }}>
              <SiteIcon url={item.url} faviconUrl={siteFavicon(favicons, item.url)} loadIcon={loadIcon} />
              <span>{compactUrl(item.url)}</span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>)}
          </div> : null}
        </div>
      </form>
      {notice ? <div className="floatingwindow-notice" role={error || active?.error ? 'alert' : 'status'} title={notice}>
        <span>{notice}</span>
        {available && shortcutNotice && status?.native !== false ? <ArcoAction onClick={() => void retry()}>重试快捷键</ArcoAction> : null}
      </div> : null}
      {available && home ? <Welcome favorites={favorites} recent={recent} favicons={favicons} loadIcon={loadIcon} onOpen={(url) => void open(url)} onToggle={(url, value) => void toggleFavorite(url, value)} /> : null}
    </section>
  );
}
