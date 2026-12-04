import { persistableAddress, persistableOrigin } from './address.js';

const MAX_WRITE_ATTEMPTS = 8;
export const MAX_RECENT_SITES = 20;
export const MAX_FAVORITE_SITES = 20;
/** 开着的那排标签页：与外壳的上限一致（每个标签页都是独立渲染进程）。 */
export const MAX_TABS = 12;

/**
 * Another host (a second window or another process holding the data.json lock)
 * can win a write for a few milliseconds. Without a pause between
 * attempts all eight retries land inside the same lock window and the visit is
 * silently lost, so back off — but stay well under the next debounced write.
 */
const RETRY_DELAY_MS = 15;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function siteAddresses(value, limit) {
  if (!Array.isArray(value)) return [];
  const sites = [];
  for (const item of value) {
    const url = persistableAddress(item);
    if (url && !sites.includes(url)) sites.push(url);
    if (sites.length === limit) break;
  }
  return sites;
}

function recentSites(value) {
  return siteAddresses(value, MAX_RECENT_SITES);
}
function favoriteSites(value) {
  return siteAddresses(value, MAX_FAVORITE_SITES);
}

/**
 * 存下来的标签页是一串地址，空串表示一个空白标签页（欢迎页）。关掉的、写坏的、
 * 变成不合法地址的条目直接丢掉——恢复时不该因为其中一条就不恢复整排。
 */
function tabUrls(value) {
  if (!Array.isArray(value)) return [];
  const urls = [];
  for (const item of value) {
    if (urls.length === MAX_TABS) break;
    if (item === '') { urls.push(''); continue; }
    const url = persistableAddress(item);
    if (url) urls.push(url);
  }
  return urls;
}

/** 当前标签页在列表里的位置；越界就落到第一页，恢复时总得有一页在前。 */
function tabIndex(value, length) {
  const index = Number.isInteger(value) ? value : 0;
  if (!length) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

/**
 * An icon as stored: an HTTP(S) address (keeping its query — `/favicon.ico?v=3` is a
 * different resource, minus the fragment), or the inline `data:image/…` a page
 * declared. Single-file sites and many SPAs ship only the inline kind, and they have
 * no `/favicon.ico` to fall back to, so keeping it is the difference between their
 * icon and a globe. One entry per site, so the length cap bounds the whole file.
 */
function persistableFavicon(value) {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u001f\u007f\\]/u.test(value)) return null;
  // Inline icons carry spaces (an SVG data URL is full of them), so they are matched
  // before the "no whitespace anywhere" rule that guards a real address.
  if (/^data:image\/[a-z0-9.+-]+[;,]/.test(value)) return value;
  if (/\s/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    return `${url.origin}${url.pathname || '/'}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * Icons are per site, not per page: the map is keyed by origin, so every page of a
 * site shares one entry and the file cannot grow with one key per visited deep link.
 */
function faviconMap(value, keep = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [site, favicon] of Object.entries(value)) {
    const key = persistableOrigin(site);
    const safeFavicon = persistableFavicon(favicon);
    if (!key || !safeFavicon || (keep && !keep.has(key))) continue;
    result[key] = safeFavicon;
  }
  return result;
}

/** Keep only the icons of sites the two lists still show, then record the fresh one. */
function keptFavicons(previous, addresses, icon, iconOrigin) {
  const origins = new Set(addresses.map(persistableOrigin).filter(Boolean));
  const result = faviconMap(previous, origins);
  if (icon && iconOrigin && origins.has(iconOrigin)) result[iconOrigin] = icon;
  return result;
}

// This handler never opens the network or controls a window.
export default function createLauncher(ctx) {
  let disposed = false;
  let queue = Promise.resolve();
  const active = () => {
    if (disposed) throw new Error('Floating Window 已停用');
  };
  async function remember(input) {
    const url = persistableAddress(input.url);
    if (!url) return { ok: true, saved: false };
    // The address the user typed before a redirect: the final address replaces it
    // instead of sitting next to it, so a single visit never fills two cards.
    const replaced = persistableAddress(input.replaces);
    const origin = persistableOrigin(url);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      if (attempt) await delay(RETRY_DELAY_MS * attempt);
      active();
      const snapshot = await ctx.readData();
      active();
      const previous =
        snapshot.value && typeof snapshot.value === 'object' && !Array.isArray(snapshot.value) ? snapshot.value : {};
      const favorites = favoriteSites(previous.favoriteUrls);
      const urls = [url, ...recentSites(previous.recentUrls).filter((item) => item !== url && item !== replaced)].slice(
        0,
        MAX_RECENT_SITES,
      );
      const favicons = keptFavicons(
        previous.favicons,
        [...urls, ...favorites],
        persistableFavicon(input.faviconUrl),
        origin,
      );
      const result = await ctx.writeData(
        { ...previous, recentUrls: urls, favicons },
        { expectedVersion: snapshot.version },
      );
      if (result?.conflict === true) continue;
      if (result?.ok !== true) throw new Error(result?.error || '保存最近地址失败');
      return { ok: true, saved: true, urls, favicons };
    }
    throw new Error('最近地址正在被其他窗口更新，请重试');
  }
  async function setFavorite(input) {
    const url = persistableAddress(input.url);
    if (!url) return { ok: true, saved: false, favorite: false };
    const favorite = input.favorite === true;
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      if (attempt) await delay(RETRY_DELAY_MS * attempt);
      active();
      const snapshot = await ctx.readData();
      active();
      const previous =
        snapshot.value && typeof snapshot.value === 'object' && !Array.isArray(snapshot.value) ? snapshot.value : {};
      const previousFavorites = favoriteSites(previous.favoriteUrls);
      const favorites = favorite
        ? [url, ...previousFavorites.filter((item) => item !== url)].slice(0, MAX_FAVORITE_SITES)
        : previousFavorites.filter((item) => item !== url);
      const result = await ctx.writeData(
        { ...previous, favoriteUrls: favorites },
        { expectedVersion: snapshot.version },
      );
      if (result?.conflict === true) continue;
      if (result?.ok !== true) throw new Error(result?.error || '保存收藏失败');
      return { ok: true, saved: true, favorite, favorites };
    }
    throw new Error('收藏正在被其他窗口更新，请重试');
  }
  async function saveTabs(input) {
    const urls = tabUrls(input?.urls);
    const activeIndex = tabIndex(input?.active, urls.length);
    if (!urls.length) return { ok: true, saved: false, urls, active: activeIndex };
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      if (attempt) await delay(RETRY_DELAY_MS * attempt);
      active();
      const snapshot = await ctx.readData();
      active();
      const previous =
        snapshot.value && typeof snapshot.value === 'object' && !Array.isArray(snapshot.value) ? snapshot.value : {};
      const result = await ctx.writeData(
        { ...previous, tabUrls: urls, tabActive: activeIndex },
        { expectedVersion: snapshot.version },
      );
      if (result?.conflict === true) continue;
      if (result?.ok !== true) throw new Error(result?.error || '保存标签页失败');
      return { ok: true, saved: true, urls, active: activeIndex };
    }
    throw new Error('标签页正在被其他窗口更新，请重试');
  }
  return {
    async request(action, input = {}) {
      active();
      if (action === 'recent') {
        const snapshot = await ctx.readData();
        active();
        return {
          urls: recentSites(snapshot.value?.recentUrls),
          favorites: favoriteSites(snapshot.value?.favoriteUrls),
          favicons: faviconMap(snapshot.value?.favicons),
        };
      }
      if (action === 'tabs') {
        const snapshot = await ctx.readData();
        active();
        const urls = tabUrls(snapshot.value?.tabUrls);
        return { urls, active: tabIndex(snapshot.value?.tabActive, urls.length) };
      }
      if (action === 'remember') {
        if (typeof input?.url !== 'string') throw new TypeError('remember.url 必须是字符串');
        const operation = queue.then(() => remember(input));
        queue = operation.catch(() => {});
        return operation;
      }
      if (action === 'favorite') {
        if (typeof input?.url !== 'string') throw new TypeError('favorite.url 必须是字符串');
        if (typeof input?.favorite !== 'boolean') throw new TypeError('favorite.favorite 必须是布尔值');
        const operation = queue.then(() => setFavorite(input));
        queue = operation.catch(() => {});
        return operation;
      }
      if (action === 'saveTabs') {
        if (!Array.isArray(input?.urls)) throw new TypeError('saveTabs.urls 必须是数组');
        const operation = queue.then(() => saveTabs(input));
        queue = operation.catch(() => {});
        return operation;
      }
      throw new Error(`未知 Floating Window 操作：${action}`);
    },
    dispose() {
      disposed = true;
    },
  };
}
