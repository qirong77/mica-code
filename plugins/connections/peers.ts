import { isRecord } from '@packages/mica-common/guards.js';
import {
  DEFAULT_RUNTIME_URL,
  isLoopbackRuntime,
  isSameRuntime,
  normalizeEntryAddress,
  normalizeRuntimeAddress,
} from '@packages/mica-web-shared/index.js';

/**
 * 「连接过哪些运行时」的纯数据层。
 *
 * 数据文件由插件前端经宿主的 `plugin-host:read-data|write-data` 读写，宿主不解析结构：
 * 连接清单是插件自己的事，宿主只提供读写。所以这里既没有 I/O 也没有 React，只有
 * 收敛规则——前端拿到的每一份 store 都先过 `normalizePeerStore`，写回去的也是它。
 *
 * 地址怎么规范、哪个是回环、两串是不是同一台，规则都在 `mica-web-shared/runtime-address`：
 * 页面、运行时探活、这份清单必须答得一样，否则「清单里有这条却连不上」会变成
 * 两个模块各说一次的问题。
 */

export const PEER_STORE_VERSION = 1;
/** 清单上限：侧栏卡片是给「几个人少台机器」用的，不是服务器书签管理器。 */
export const MAX_PEERS = 8;
/** 备注只是这条记录认得出来的名字，限长免得把卡片撑变形。 */
export const MAX_PEER_NOTE_LENGTH = 40;

export type PeerEntry = { url: string; note: string; kind?: 'web' };
export type PeerStore = { version: number; peers: PeerEntry[] };

/**
 * 门禁页（登录 / 口令页）通常不是目的地：它 `next` 指向的那条路径才是。
 *
 * 连一台开了访问门禁的机器时，第一屏往往是它自己的登录页。把那张页面记进清单，之后每次
 * 点它都只会再要一次口令——明明 cookie 还在，静态登录页也不会替你跳走。所以清单里的网页
 * 地址一律先过这里：认得出来就把地址换成它背后的入口，认不出来原样返回。
 *
 * 只认「路径像登录页 + 带一个站内绝对路径的参数」这一种形状，不做通用跳转：猜错的代价是
 * 把用户送到他没要求的页面。
 */
const GATE_PATH = /(?:^|[/_.-])(?:login|log-in|signin|sign-in|auth|sso|access|passport)(?:[/_.-]|$)/i;
const GATE_TARGET_PARAM =
  /^(?:next|redirect|redirect_uri|redirect_url|return|return_to|returnto|returnurl|continue|goto)$/i;

export function resolveGateTarget(value: unknown): string | null {
  const entry = normalizeEntryAddress(value);
  if (!entry) return null;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (!GATE_PATH.test(url.pathname)) return entry;
  for (const [name, raw] of url.searchParams) {
    if (!GATE_TARGET_PARAM.test(name)) continue;
    const target = raw.trim();
    // 只接站内绝对路径：`//evil.example` 是协议相对地址，`..` 能跳出站点。
    if (!target.startsWith('/') || target.startsWith('//')) continue;
    if (target.includes('\\') || target.includes('..')) continue;
    try {
      return new URL(target, url.origin).href;
    } catch {
      continue;
    }
  }
  return entry;
}

export function emptyPeerStore(): PeerStore {
  return { version: PEER_STORE_VERSION, peers: [] };
}

/**
 * 两条记录是不是同一台机器。
 *
 * 直连地址照旧按 host 比（`192.168.1.5` 与 `http://192.168.1.5:8787` 是同一台）；
 * 普通网页按完整入口地址比。
 */
export function samePeer(a: unknown, b: unknown): boolean {
  // 普通网页是具体的入口地址，不是 Mica 运行时；同一站点的不同路径也应各自留在清单里。
  const leftWeb = webEntryAddress(a);
  const rightWeb = webEntryAddress(b);
  if (leftWeb || rightWeb) return leftWeb !== null && leftWeb === rightWeb;
  return isSameRuntime(a, b);
}

/**
 * 当前清单被手改过时：非法项丢掉、同 host 去重、超上限截断。
 *
 * 运行时只认 version 1 的当前对象形态，不解析旧地址数组。
 */
export function normalizePeerStore(raw: unknown): PeerStore {
  if (!isRecord(raw) || raw.version !== PEER_STORE_VERSION || !Array.isArray(raw.peers)) {
    return emptyPeerStore();
  }
  const peers: PeerEntry[] = [];
  for (const value of raw.peers) {
    const entry = asPeerEntry(value);
    if (!entry) continue;
    if (peers.some((existing) => samePeerEntry(existing, entry))) continue;
    peers.push(entry);
    if (peers.length >= MAX_PEERS) break;
  }
  return { version: PEER_STORE_VERSION, peers };
}

/** 备注是单行文本：折叠空白、去首尾、限长（与旧的页面清单保持同一套规则）。 */
export function normalizePeerNote(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_PEER_NOTE_LENGTH);
}

/**
 * 记一台连上的运行时：排到最前，备注保留。
 *
 * 备注属于这台机器（「办公室的 Mac」不会因为又连了一次就不成立），所以重新连接只调整
 * 位置。地址非法时原样返回 store，调用方照旧渲染。
 */
export function rememberPeer(store: PeerStore, url: unknown, label?: unknown, kind?: 'web'): PeerStore {
  const entry = asPeerEntry({ url, note: '', kind });
  if (!entry) return store;
  const current = normalizePeerStore(store);
  const existing = current.peers.find((peer) => samePeerEntry(peer, entry));
  // 探活带回来的名字只作为「还没有备注」时的默认值：
  // 用户自己起的备注永远优先，重新连接也不会被覆盖。
  const fallback = normalizePeerNote(label);
  const peers = [
    { url: entry.url, note: existing?.note || fallback, ...(entry.kind ? { kind: entry.kind } : {}) },
    ...current.peers.filter((peer) => !samePeerEntry(peer, entry)),
  ];
  return { version: PEER_STORE_VERSION, peers: peers.slice(0, MAX_PEERS) };
}

/**
 * 改某条记录的备注。成员只由 `rememberPeer` 加，所以地址不在清单里时原样返回：
 * 没有这一条就无处安放备注，也不该凭一个备注把没连过的地址记进来。
 */
export function setPeerNote(store: PeerStore, url: unknown, note: unknown): PeerStore {
  // 先规范化再比：用户可能只写 `10.0.0.2:9102`，而清单里存的是补过协议的地址
  const target = normalizeEntryAddress(url);
  if (!target) return store;
  const peers = normalizePeerStore(store).peers;
  const index = peers.findIndex((peer) => samePeerEntry(peer, { url: target, note: '' }));
  if (index < 0) return store;
  const next = [...peers];
  next[index] = { ...peers[index]!, note: normalizePeerNote(note) };
  return { version: PEER_STORE_VERSION, peers: next };
}

/** 清单里某个地址的那条记录（没有就返回 null）。 */
export function findPeer(store: PeerStore, url: unknown): PeerEntry | null {
  const target = normalizeEntryAddress(url);
  if (!target) return null;
  return normalizePeerStore(store).peers.find((peer) => samePeerEntry(peer, { url: target, note: '' })) ?? null;
}

/**
 * 卡片里要列出来的其他运行时。
 *
 * 当前这台由卡片单独一行标出来，所以不在清单里重复；当前不在本机时，「本机」那个默认
 * 地址也不出现——它已经作为「回到本机」固定在卡片上，列在这里只是同一行写两遍。
 */
export function peerRows(current: unknown, store: PeerStore, localHost?: string): PeerEntry[] {
  const target = normalizeRuntimeAddress(current);
  const showLocal = localHost ? !samePeer(current, localHost) : !target || !isLoopbackRuntime(target);
  return normalizePeerStore(store).peers.filter((peer) => {
    if (samePeer(peer.url, current)) return false;
    if (showLocal && (isSameRuntime(peer.url, DEFAULT_RUNTIME_URL) || (localHost && samePeer(peer.url, localHost))))
      return false;
    return true;
  });
}

function asPeerEntry(value: unknown): PeerEntry | null {
  if (!isRecord(value)) return null;
  // 普通网页保留完整入口（门禁页换成它背后的入口）；直连运行时补 8787 并丢掉路径。
  const web = value.kind === 'web';
  const url = web ? resolveGateTarget(value.url) : normalizeRuntimeAddress(value.url);
  if (!url) return null;
  const kind = web ? 'web' : undefined;
  return { url, note: normalizePeerNote(value.note), ...(kind ? { kind } : {}) };
}

function samePeerEntry(a: PeerEntry, b: PeerEntry): boolean {
  if (a.kind === 'web') return normalizeEntryAddress(a.url) === normalizeEntryAddress(b.url);
  if (b.kind === 'web') return false;
  return samePeer(a.url, b.url);
}

/**
 * 普通网页的清单地址。带路径/查询的地址本身就是网页入口；根地址则用外部域名且没有显式
 * 端口这一特征识别。真正写入网页历史时会带 `kind: 'web'`，这样 localhost 等带端口的网页
 * 也能保留完整入口；没有 kind 的旧项仍按 Mica 运行时地址解析。
 */
function webEntryAddress(value: unknown): string | null {
  const entry = normalizeEntryAddress(value);
  if (!entry) return null;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internal =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const authority =
    String(value ?? '')
      .trim()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .split(/[/?#]/)[0] ?? '';
  const explicitPort = /:\d+$/.test(authority) || (host.includes(':') && authority.includes(']'));
  // 带端口的地址以及内网主机名仍按 Mica 运行时处理，即使入口后面带了路径；探活返回的
  // 普通网页才会把这类地址保留下来。否则旧的运行时链接 `mac.local:9102/files` 会被误当成
  // 网页，导致同一台机器在清单里出现两条记录。
  if (url.pathname !== '/' || url.search || url.hash) return entry;
  if (!internal && !explicitPort) return entry;
  return null;
}
