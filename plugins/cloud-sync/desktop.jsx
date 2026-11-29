import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronLeft,
  Cloud,
  Copy,
  Ellipsis,
  Eraser,
  GitCommit,
  HardDrive,
  Link2,
  Monitor,
  NotebookPen,
  Plus,
  RefreshCw,
  Send,
  Server,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { Button, Input, MenuItem, MenuList, MenuSeparator, SelectMenu } from '@mica-config-ui/web';
import {
  REMOTE_VIEW,
  createRemoteGate,
  newRequestId,
  remoteActionBlock,
  remoteActionItems,
  remoteActionLabel,
  remoteActionRequest,
  remoteActionTarget,
  remoteAskForDock,
  remoteAwaitingConfirmation,
  remoteCatalogError,
  remoteDeviceRows,
  remoteDraftKey,
  remoteOperation,
  remoteOperationLine,
  remotePollDelay,
  remoteRecentsFor,
  remoteRouteMismatch,
  remoteRouteFromSearch,
  remoteRouteTarget,
  remoteRows,
  remoteSearchFor,
  remoteSendBlock,
  remoteShortPath,
  remoteStatusFitsRoute,
  remoteStatusText,
  remoteTargetLabel,
  remoteTurnRequestId,
  readRemoteDrafts,
  sameRemoteTarget,
  writeRemoteDraft,
} from './remote-workspace.js';
import './desktop.css';

/**
 * Cloud Sync 的页面与输入框入口。
 *
 * 两件事在这一个文件里：
 * 1. **同步状态页**（默认视图）：把后端说的事实画出来，并给一块「远程工作区」的入口。
 * 2. **远程工作区**（`?view=remote`）：选一台电脑 + 它授权的目录，然后像平时一样对话。
 *    那条会话跑在那台机器上——模型、工具、文件、Git 都是它的，这边只负责说和看。
 *
 * 判「能不能发、这句话属于哪条会话、事件怎么画成行」全在 `remote-workspace.js`
 * （纯函数 + 单测）；这里只画。
 *
 * 为什么不是本机对话：本机的对话组件一挂上就会去开本机的会话宿主、往里发本机的消息。
 * 这块界面只认 `launcher.request('remote*')` 回来的状态：它没有本机会话，不碰本机
 * 模型 / 文件 / Git / 附件，也没有「在本地继续」这种含糊的退路。
 */

const EMPTY_CATALOG = { devices: [], paired: [], recent: [], serving: null };
/** 设备 / 目录列表只在选择面看，慢一拍没关系。 */
const CATALOG_MS = 15_000;

function errorText(problem) {
  return problem?.message || String(problem || '');
}

/**
 * 同一条会话却换了地方（或地址本身就对不上）时的那句话。
 *
 * 服务端会用同一个 `conversationId` + 另一个目录重放一条会话，深链也可能把 id 与目录
 * 拼错——两种都只能让人回去重新选：这边没有任何「按 id 猜目录」的余地。
 */
function routeConflictText(conflict) {
  if (!conflict) return '';
  if (conflict.field === 'cwd') {
    return `这条会话现在在 ${conflict.actual}，和地址里的 ${conflict.expected} 不是同一个目录——同一条会话换了目录，要回到设备列表重新选`;
  }
  if (conflict.field === 'deviceId') {
    return `这条会话现在绑在另一台电脑（${String(conflict.actual).slice(0, 8)}），和地址里的 ${String(conflict.expected).slice(0, 8)} 对不上——回到设备列表重新选`;
  }
  return '地址里的这条会话已经不是刚才那条了，回到设备列表重新选一条';
}

/**
 * 上一次打开的远程会话（只在这次应用生命周期里记着）。
 *
 * 「刚才那条在哪」是个真实需求：关掉整页、刷新窗口之后，选择面第一行就该是它，
 * 而不是让人从头翻目录。
 */
let lastRemote = null;

/* ------------------------------------------------------------------ 同步状态页 */

const EMPTY_STATUS = null;

function formatTime(value) {
  if (!value) return '还没同步过';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const diff = Date.now() - date.getTime();
  if (diff >= 0 && diff < 60_000) return '刚刚';
  const absolute = date.toLocaleString('zh-CN', { hour12: false });
  if (diff >= 0 && diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前 · ${absolute}`;
  return absolute;
}

function outcomeTone(report) {
  if (!report) return 'idle';
  if (report.outcome === 'ok') return 'ok';
  if (report.outcome === 'idle') return 'idle';
  return 'error';
}

function outcomeLabel(report) {
  if (!report) return '等待第一次同步';
  if (report.outcome === 'ok') return '同步正常';
  if (report.outcome === 'idle') return '未启用';
  if (report.outcome === 'offline') return '连不上服务端';
  return '同步失败';
}

/**
 * 插件页的根。
 *
 * 路由只有两个值：默认的同步状态，和 `view=remote` 的远程工作区。地址由 `api.page`
 * 管，所以「从输入框直达远程工作区」是一个真地址——刷新、复制、独立打开都还在那一块。
 */
export function Page({ api }) {
  const [route, setRoute] = useState(() => remoteRouteFromSearch(api?.page?.search?.() ?? {}));
  const navigate = useCallback(
    (next) => {
      setRoute(next);
      api?.page?.setSearch?.(remoteSearchFor(next));
    },
    [api],
  );
  // 「上次那条会话」跟着路由走：深链直接进会话时也记得住，回到选择面第一行就有它
  useEffect(() => {
    if (route.conversationId) lastRemote = { ...route };
  }, [route.conversationId, route.deviceId, route.cwd]);
  /*
   * 进远程工作区就把它钉在窗口地址上：这一块是**一条会话**，主窗口刷新不该把人踢回
   * 本机对话。钉住之后刷新由运行时按那个地址挂独立页（`PluginPageWindow`），仍然是
   * 同一条远程会话、同一份缓存；只有「切回本机」才回到 `/`。
   */
  useEffect(() => {
    if (route.view === REMOTE_VIEW) api?.page?.pin?.();
  }, [api, route.view]);
  if (route.view === REMOTE_VIEW) {
    return <RemoteWorkspace api={api} route={route} onRoute={navigate} surface="page" />;
  }
  return <SyncStatusPage api={api} onOpenRemote={() => navigate({ view: REMOTE_VIEW })} />;
}

/**
 * 清单 `desktop.launcher` 的浮窗（设置里的按钮、全局快捷键都走这里）。
 *
 * 浮窗装的就是**同一份**远程工作区：选择面 + 对话面，`AskDock` 由宿主在浮窗这一层也
 * 提供（`PluginLauncher` 的 `api.ui`），所以那边抛回来的选择题在这里一样能答。默认
 * 落在上次那条会话上，没有就是选电脑那一屏。
 *
 * 与整页的区别只有两处：没有地址可钉（浮窗不是窗口地址）、「切回本机」变成「收起」
 * （`api.launcher.close()`，浮窗本来就是按住快捷键随时开的那种窗口）。
 */
export function Launcher({ api }) {
  const [route, setRoute] = useState(() =>
    lastRemote?.conversationId
      ? { ...lastRemote, view: REMOTE_VIEW }
      : { view: REMOTE_VIEW, conversationId: '', deviceId: '', cwd: '' },
  );
  return <RemoteWorkspace api={api} route={route} onRoute={setRoute} surface="launcher" />;
}

function SyncStatusPage({ api, onOpenRemote }) {
  const launcher = api?.launcher ?? null;
  const [status, setStatus] = useState(EMPTY_STATUS);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    if (typeof launcher?.request !== 'function') {
      setError('当前宿主没有启动同步后端');
      setLoaded(true);
      return;
    }
    try {
      setStatus(await launcher.request('status', {}));
      setError('');
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setLoaded(true);
    }
  }, [launcher]);

  useEffect(() => {
    void refresh();
    // 同步是后台任务，页面只按固定节奏重读状态；没有订阅通道，也不需要伪造实时。
    const timer = setInterval(() => void refresh(), 5_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const run = useCallback(
    async (action, label) => {
      if (typeof launcher?.request !== 'function') return;
      setBusy(label);
      setNotice('');
      try {
        const result = await launcher.request(action, {});
        if (action === 'syncNow' && result?.report) {
          const report = result.report;
          setNotice(
            report.outcome === 'ok'
              ? `完成：上传 ${report.uploaded}，下载 ${report.downloaded}，删除 ${report.deleted}，冲突 ${report.conflicts}`
              : report.message || outcomeLabel(report),
          );
        }
        if (action === 'testConnection' && result?.ok) {
          setNotice(`连接正常：服务端有 ${result.remote?.documents ?? 0} 份文档、${result.remote?.machines ?? 0} 台机器`);
        }
        if (action === 'resetCursor') setNotice('已重置同步游标，下一轮会按服务端现状重新对齐');
        setError('');
        setStatus(await launcher.request('status', {}));
      } catch (problem) {
        setError(errorText(problem));
      } finally {
        setBusy('');
      }
    },
    [launcher],
  );

  const report = status?.lastReport ?? null;
  const tone = outcomeTone(report);
  const configured = status?.configured === true;
  const kinds = useMemo(() => status?.kinds ?? { session: 0, config: 0, asset: 0 }, [status]);

  return (
    <div className="cloud-sync-page">
      <header className="cloud-sync-head">
        <div className="cloud-sync-head-main">
          <span className={`cloud-sync-dot cloud-sync-dot-${tone}`} aria-hidden="true" />
          <div>
            <h1>Cloud Sync</h1>
            <p className="cloud-sync-sub">
              {status?.machine?.name || '这台机器'}
              {status?.serverUrl ? ` → ${status.serverUrl}` : ''}
            </p>
          </div>
        </div>
        <div className="cloud-sync-actions">
          <Button size="compact" disabled={!configured || Boolean(busy)} onClick={() => void run('syncNow', 'sync')}>
            {busy === 'sync' ? '同步中…' : '立即同步'}
          </Button>
          <Button size="compact" variant="ghost" disabled={Boolean(busy)} onClick={() => void refresh()}>
            <RefreshCw size={14} />
          </Button>
        </div>
      </header>

      {!configured && loaded ? (
        <section className="cloud-sync-empty">
          <Cloud size={28} />
          <h2>还没有连上同步服务</h2>
          <p>
            先填「同步服务地址」和「同步口令」。口令在每台机器上填同一串，它同时决定加密密钥和账号归属；
            口令只留在本机，服务端拿到的只是由它派生出来的令牌。
          </p>
          <Button size="compact" onClick={() => void launcher?.configure?.().catch((problem) => setError(errorText(problem)))}>
            打开插件设置
          </Button>
        </section>
      ) : null}

      {configured ? (
        <>
          <section className="cloud-sync-tiles">
            <article className="cloud-sync-tile">
              <span className="cloud-sync-tile-label">已同步对象</span>
              <strong className="cloud-sync-tile-value">{status?.syncedDocuments ?? 0}</strong>
              <span className="cloud-sync-tile-hint">
                会话 {kinds.session ?? 0} · 配置 {kinds.config ?? 0} · 图片 {kinds.asset ?? 0}
              </span>
            </article>
            <article className="cloud-sync-tile">
              <span className="cloud-sync-tile-label">上次同步</span>
              <strong className="cloud-sync-tile-value cloud-sync-tile-value-sm">
                {formatTime(status?.lastSyncAt)}
              </strong>
              <span className="cloud-sync-tile-hint">
                {status?.autoSync ? `每 ${status?.intervalSeconds ?? 60} 秒自动同步` : '自动同步已关闭'}
              </span>
            </article>
            <article className="cloud-sync-tile">
              <span className="cloud-sync-tile-label">游标</span>
              <strong className="cloud-sync-tile-value">{status?.cursor ?? 0}</strong>
              <span className="cloud-sync-tile-hint">服务端变更序号，越大说明拉过越多</span>
            </article>
            <article className="cloud-sync-tile">
              <span className="cloud-sync-tile-label">机器 ID</span>
              <strong className="cloud-sync-tile-value cloud-sync-tile-value-mono" title={status?.machine?.id || ''}>
                {(status?.machine?.id || '未生成').slice(0, 8)}
              </strong>
              <span className="cloud-sync-tile-hint">会话里记的就是它</span>
            </article>
          </section>

          <section className="cloud-sync-report">
            <div className={`cloud-sync-report-head cloud-sync-report-${tone}`}>
              {tone === 'ok' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
              <span>{outcomeLabel(report)}</span>
              {report?.message ? <em>{report.message}</em> : null}
            </div>
            <div className="cloud-sync-report-grid">
              <span>
                <ArrowUpFromLine size={14} /> 上传 <strong>{report?.uploaded ?? 0}</strong>
              </span>
              <span>
                <ArrowDownToLine size={14} /> 下载 <strong>{report?.downloaded ?? 0}</strong>
              </span>
              <span>
                删除 <strong>{report?.deleted ?? 0}</strong>
              </span>
              <span>
                冲突 <strong>{report?.conflicts ?? 0}</strong>
              </span>
              <span>
                跳过 <strong>{report?.skipped ?? 0}</strong>
              </span>
            </div>
          </section>

          <section className="cloud-sync-notes">
            <h2>
              <Server size={15} /> 同步范围
            </h2>
            <p>
              会话、会话引用的图片、以及 <code>config.json</code> / <code>plugins-state.json</code> /{' '}
              <code>plugin-settings/*</code> 这类配置会跟着走。机器身份（<code>machine.json</code>）、本机门禁
              （<code>remote-access.json</code>）、缓存与历史索引、以及本插件的口令都留在本机。
            </p>
            <h2>
              <HardDrive size={15} /> 单个文件上限
            </h2>
            <p>
              当前 {status?.maxDocumentMiB ?? 64} MiB。超过上限的会话或图片不会同步，会在「跳过」里计数——
              与其让一条超大会话把每轮同步都拖住，不如让它留在这台机器上。
            </p>
          </section>

          <RemoteEntryCard api={api} onOpenRemote={onOpenRemote} />

          <section className="cloud-sync-footer">
            <Button size="compact" variant="ghost" disabled={Boolean(busy)} onClick={() => void run('testConnection', 'test')}>
              {busy === 'test' ? '测试中…' : '测试连接'}
            </Button>
            <Button size="compact" variant="ghost" disabled={Boolean(busy)} onClick={() => void run('resetCursor', 'reset')}>
              {busy === 'reset' ? '重置中…' : '重置游标'}
            </Button>
            <Button size="compact" variant="ghost" onClick={() => void launcher?.configure?.().catch((problem) => setError(errorText(problem)))}>
              插件设置
            </Button>
            <span className="cloud-sync-path" title={status?.statePath || ''}>
              状态文件：{status?.statePath || '—'}
            </span>
          </section>
        </>
      ) : null}

      {notice ? <p className="cloud-sync-notice">{notice}</p> : null}
      {error ? <p className="cloud-sync-error">{error}</p> : null}
    </div>
  );
}

/**
 * 同步页里的那块入口：说清楚「这边能不能被远程操作」，并把要干活的人送进远程工作区。
 * 这里不画会话流——那是远程工作区整页的事（这一块以前有一份重复的对话框，删掉了）。
 */
function RemoteEntryCard({ api, onOpenRemote }) {
  const [serving, setServing] = useState(null);
  useEffect(() => {
    let alive = true;
    void Promise.resolve(api?.launcher?.request?.('remoteDevices', {}))
      .then((result) => {
        if (alive) setServing(result?.serving ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [api]);
  const workspaces = Array.isArray(serving?.workspaces) ? serving.workspaces : [];
  return (
    <section className="cloud-sync-remote">
      <h2>
        <Monitor size={15} /> 远程工作区
      </h2>
      <p className="cloud-sync-remote-hint">
        选一台电脑和它授权的目录，那句话就在那台机器上跑：模型、工具、文件、Git 全用它的，这边只负责说和看。
        两台机器都只连同步服务，不开端口、不传文件，通道里只有加密后的一问一答。
      </p>
      <div className="cloud-sync-remote-serving">
        本机：{workspaces.length ? `可被远程操作 · ${workspaces.length} 个目录` : '没有授权任何目录（不接受远程操作）'}
        {serving?.peers?.length ? ` · ${serving.peers.length} 台已配对` : ''}
        {serving?.error ? ` · ${serving.error}` : ''}
      </div>
      <div className="cloud-sync-actions">
        <Button size="compact" onClick={onOpenRemote}>
          <Monitor size={13} /> 打开远程工作区
        </Button>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ 远程工作区 */

/**
 * 远程工作区：没选会话时是「最近对话 / 设备 / 目录 / 配对 / 授权」的选择面，
 * 选好之后是同一条会话的对话面。两面共用一份状态，切走时把「哪条会话是当前」写回地址。
 */
function RemoteWorkspace({ api, route, onRoute, surface = 'page' }) {
  const launcher = api?.launcher ?? null;
  const conversationId = route.conversationId;
  const [catalog, setCatalog] = useState(EMPTY_CATALOG);
  const [catalogError, setCatalogError] = useState('');
  const [status, setStatus] = useState(null);
  const [pollError, setPollError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  // 草稿按会话留在**这个窗口**里（sessionStorage）：刷新、返回再进来都还在，
  // 关掉窗口就没了，也从不发给执行端
  const [drafts, setDrafts] = useState(() => readRemoteDrafts());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [answering, setAnswering] = useState(false);
  const [retry, setRetry] = useState(null);
  // 远程动作：菜单（含打开那一刻的目标快照）与这边还没等到回包的那一次
  const [menu, setMenu] = useState(null);
  const [delivering, setDelivering] = useState(null);
  const [invite, setInvite] = useState({ deviceId: '', code: '' });
  const [ownCode, setOwnCode] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState('');
  // 同一个 conversationId 却指向另一个目录 / 机器：这份状态不能用，人得回去重新选
  const [routeConflict, setRouteConflict] = useState(null);

  const gateRef = useRef(null);
  const openingRef = useRef(0);
  if (!gateRef.current) gateRef.current = createRemoteGate();
  const gate = gateRef.current;

  /*
   * 目标三件（会话 + 电脑 + 目录）就是地址里的那三件。
   *
   * 远程调用每次都三件一起发（后端逐项校验）：深链把 `conversationId` 和显示的
   * `deviceId` / `cwd` 分开写，只发 id 等于让对端去猜——同一个 id 可能被按另一个目录
   * 重放。缺一件的链接不去猜（不轮询、不发、不操作），请人回去重新选。
   */
  const routeTarget = useMemo(
    () => remoteRouteTarget(route),
    [route.conversationId, route.deviceId, route.cwd],
  );
  const routeRef = useRef(route);
  routeRef.current = route;
  const routeTargetRef = useRef(routeTarget);
  routeTargetRef.current = routeTarget;

  /*
   * 只有**确实属于当前路由**的那份状态才算数。
   *
   * 换会话（A→B）或回到目录选择时，上一条的整份状态都还在内存里；直接拿它画，就会出现
   * 「B 上还挂着一张 A 的选择题，而且点得动」。所以这里先对齐三件，之后所有渲染与操作
   * 一律用这份 `current`，不再碰原始 state。
   */
  const current = remoteStatusFitsRoute(status, route) ? status : null;
  const statusRef = useRef(null);
  statusRef.current = current;

  // 对端给的是那条会话的完整快照：每来一份就整份重画，不累积、不按 seq 丢更新
  const rows = useMemo(() => remoteRows(current?.events), [current]);

  const call = useCallback(
    async (action, input) => {
      if (typeof launcher?.request !== 'function') throw new Error('当前宿主没有启动同步后端');
      return launcher.request(action, input ?? {});
    },
    [launcher],
  );

  const draftKey = remoteDraftKey({ conversationId, deviceId: route.deviceId, cwd: route.cwd });
  const draft = drafts[draftKey] ?? '';

  const writeDraft = useCallback(
    (value) => {
      const next = writeRemoteDraft(draftsRef.current, draftKey, value);
      draftsRef.current = next;
      setDrafts(next);
    },
    [draftKey],
  );

  /*
   * 「离开这一层」：整页是回到盖住的本机对话（`api.page.close()`），浮窗是把它收起来
   * （`api.launcher.close()`，快捷键再按一次就回来）。两者都不碰对端那条会话。
   */
  const closeSurface = useCallback(() => {
    if (surface === 'launcher') {
      void Promise.resolve(launcher?.close?.()).catch(() => {});
      return;
    }
    api?.page?.close?.();
  }, [api, launcher, surface]);
  const closeLabel = surface === 'launcher' ? '收起' : '切回本机';

  /**
   * 把一份回来的状态落地：先判「是不是这条路由的」，再整份替换。
   *
   * 三件对不上的一律不落地：换会话之后 A 的回包、同一个 id 却指向另一个目录的状态，
   * 都不许显示，更不许被拿去发消息。同一条会话但目录对不上是**要人处理**的情况
   * （会话被换到别处了），所以记下来在界面上说清楚，请人回去重新选。
   */
  const applyStatus = useCallback(
    (token, next) => {
      if (!next || typeof next !== 'object') return false;
      // 一律按**最新**路由判：回包在路上时人可能已经切到另一条，或退回目录选择
      const active = routeRef.current;
      const mismatch = remoteRouteMismatch(next, active);
      if (mismatch) {
        if (next.conversationId && next.conversationId === active.conversationId) {
          // 每轮轮询都会带回同一份「对不上」，值没变就别再触发一次渲染
          setRouteConflict((previous) =>
            previous && previous.field === mismatch.field && previous.expected === mismatch.expected && previous.actual === mismatch.actual
              ? previous
              : mismatch,
          );
        }
        return false;
      }
      if (!gate.accept(token, next, active)) return false;
      setStatus(next);
      setPollError('');
      setRouteConflict(null);
      return true;
    },
    [gate],
  );

  const reloadCatalog = useCallback(async () => {
    try {
      const result = await call('remoteDevices', {});
      setCatalog(result ?? EMPTY_CATALOG);
      setCatalogError(remoteCatalogError(result));
      return result ?? null;
    } catch (problem) {
      setCatalogError(errorText(problem));
      return null;
    }
  }, [call]);

  // 只在选择面拉设备：会话面已经有自己的轮询，不必再多一条常驻请求
  useEffect(() => {
    if (conversationId) return undefined;
    let alive = true;
    let timer = null;
    const tick = async () => {
      if (!alive) return;
      await reloadCatalog();
      if (alive) timer = setTimeout(tick, CATALOG_MS);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [conversationId, reloadCatalog]);

  /*
   * 会话的轮询。
   *
   * 进一条会话（刚打开的，或刷新页面后从地址里认出来的）先要一份对端权威快照，
   * 之后才按节奏读。节奏跟着状态走：有轮次在跑 / 有题要答 / 等确认时快一点，
   * 空闲时慢一点——没人在看的时候不该一直对刷。串行而非 setInterval：一轮没回来
   * 就不发下一轮；页面看不见时按空闲节奏走。
   *
   * 请求带**目标三件**（会话 + 电脑 + 目录），不靠 `status` 里那几件——首次进入时还
   * 没有状态，地址就是唯一的来源。地址里缺一件就不问（后端会直接退回来），界面请人重选。
   */
  useEffect(() => {
    if (!conversationId) {
      setStatus(null);
      setAnswering(false);
      setRetry(null);
      setRouteConflict(null);
      return undefined;
    }
    if (!routeTarget) {
      setStatus(null);
      return undefined;
    }
    let alive = true;
    let timer = null;
    let refresh = true;
    const tick = async () => {
      if (!alive) return;
      const token = gate.begin();
      const wantsRefresh = refresh;
      refresh = false;
      try {
        const next = await call('remotePoll', {
          ...routeTarget,
          ...(wantsRefresh ? { refresh: true } : {}),
        });
        if (!alive) return;
        applyStatus(token, next);
      } catch (problem) {
        if (alive) setPollError(errorText(problem));
      } finally {
        if (alive) {
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          timer = setTimeout(tick, remotePollDelay(statusRef.current, hidden));
        }
      }
    };
    timer = setTimeout(tick, 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [applyStatus, call, conversationId, gate, routeTarget]);

  useEffect(() => {
    setAnswering(false);
  }, [current?.ask?.id]);

  // 换会话 / 换目录就把上一条的报错、「重试」、菜单和动作状态收掉：它们都属于另一条
  useEffect(() => {
    setActionError('');
    setRetry(null);
    setMenu(null);
    setDelivering(null);
    setBusy('');
    setAnswering(false);
    setRouteConflict(null);
    // 已经拿到的整份状态也要判一次：不属于新目标的（连同它的选择题）立刻丢掉
    setStatus((previous) => (previous && remoteStatusFitsRoute(previous, routeRef.current) ? previous : null));
  }, [conversationId, route.deviceId, route.cwd]);

  /*
   * 新内容往下顶：只有用户本来就在底部才跟着走。翻上去看历史时不该被拽回末尾——
   * 远端随时可能来一份新快照，跟着跳等于根本读不了。
   */
  const streamBoxRef = useRef(null);
  const stickRef = useRef(true);
  useEffect(() => {
    const box = streamBoxRef.current;
    if (box && stickRef.current) box.scrollTop = box.scrollHeight;
  }, [rows]);

  const openConversation = useCallback(
    async ({ deviceId, cwd, conversationId: existing = '' }) => {
      setBusy(`open:${deviceId}`);
      setActionError('');
      setNotice('');
      const token = gate.begin();
      const opening = ++openingRef.current;
      try {
        const next = await call('remoteOpen', {
          deviceId,
          cwd,
          ...(existing ? { conversationId: existing } : {}),
        });
        if (!next?.conversationId) throw new Error('那台电脑没有给出会话 id');
        if (opening !== openingRef.current || !gate.accept(token, next, next.conversationId)) return;
        setStatus(next);
        setRetry(null);
        setRouteConflict(null);
        onRoute({
          view: REMOTE_VIEW,
          conversationId: next.conversationId,
          deviceId: next.deviceId || deviceId,
          cwd: next.cwd || cwd,
        });
        void reloadCatalog();
      } catch (problem) {
        // 只有人还停在选择面时才报：中途切走之后这句属于别处
        if (opening === openingRef.current && !routeRef.current.conversationId) setActionError(errorText(problem));
      } finally {
        if (opening === openingRef.current) setBusy('');
      }
    },
    [call, gate, onRoute, reloadCatalog],
  );

  const refreshConversation = useCallback(async () => {
    const target = routeTargetRef.current;
    if (!target) return;
    setBusy('refresh');
    const token = gate.begin();
    try {
      const next = await call('remotePoll', { ...target, refresh: true });
      applyStatus(token, next);
    } catch (problem) {
      // 报错也只报给它本来那条：中途切走之后这句属于别处
      if (sameRemoteTarget(target, routeTargetRef.current)) setPollError(errorText(problem));
    } finally {
      setBusy('');
    }
  }, [applyStatus, call]);

  /*
   * 右键菜单 / 头部按钮打开的是同一份动作表：Commit 与三种压缩。
   *
   * **目标在打开这一刻就定下来**（哪条会话、哪台电脑、哪个目录，`remoteActionTarget`）。
   * 菜单开着的时候路由可能已经换了会话，那时这一下属于刚才那条——跟当前会话对不上就整条
   * 丢掉，不把「提交」发给另一条对话。
   */
  const openActionMenu = useCallback(
    (point) => {
      // 路由本身对不上（同一条会话换了目录）时先回去重选，别让人再点一次动作
      if (routeConflict) return;
      // 目标就是地址里的那三件（缺件的链接连菜单都不开），状态只补 sessionId 与显示名
      const target = remoteActionTarget(routeRef.current, statusRef.current);
      if (!target) return;
      // 菜单宽高是估的，只用来在贴近右 / 下边缘时向内收，不越出窗口
      const width = 236;
      const height = 232;
      const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth || 0;
      const viewportHeight = typeof window === 'undefined' ? 0 : window.innerHeight || 0;
      const clamp = (value, limit) => Math.max(8, Math.min(value, Math.max(8, limit)));
      setMenu({
        x: clamp(point?.x ?? 0, viewportWidth - width),
        y: clamp(point?.y ?? 0, viewportHeight - height),
        target,
      });
    },
    [routeConflict],
  );

  const closeActionMenu = useCallback(() => {
    setMenu(null);
  }, []);

  // 点到菜单外面、窗口失焦就先收起：菜单不该挂在别的东西上
  useEffect(() => {
    if (!menu) return undefined;
    const dismiss = (event) => {
      if (event.target instanceof Element && event.target.closest('.cloud-sync-menu')) return;
      // 那一枚按钮自己管开合（点第二下是收起），别在这里先关掉再让它开回来
      if (event.target instanceof Element && event.target.closest('.cloud-sync-menu-trigger')) return;
      setMenu(null);
    };
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('blur', closeActionMenu);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('blur', closeActionMenu);
    };
  }, [closeActionMenu, menu]);

  /**
   * 发一次远程动作。
   *
   * 回包与 `remotePoll` 是同一份状态，所以照样过闸门落地。失败时**不重发、不猜结论**：
   * 后端会把每一次投递记成 `status.operation`（投递中 / 进行中 / 结果 / 不确定），所以
   * 回执丢在路上的那一次，下一次轮询照样能把它找回来——这里只如实说「没送达 + 原因」。
   */
  const runAction = useCallback(
    async (action, target) => {
      setMenu(null);
      if (!target || !action) return;
      // 菜单开着的时候切走了（换会话 / 换目录 / 退回选择面）：这一下属于刚才那条，丢掉
      if (!sameRemoteTarget(target, routeTargetRef.current)) return;
      const live = statusRef.current;
      const reason = remoteActionBlock(live, action, target.conversationId);
      if (reason) {
        setActionError(reason);
        return;
      }
      const requestId = newRequestId();
      const input = remoteActionRequest(target, action, requestId, live?.sessionId ?? '');
      if (!input) {
        setActionError('会话已变更，请重新打开操作菜单');
        return;
      }
      setBusy('action');
      setActionError('');
      setDelivering({ requestId, action, ...target });
      const token = gate.begin();
      try {
        applyStatus(token, await call('remoteAction', input));
      } catch (problem) {
        if (sameRemoteTarget(target, routeTargetRef.current)) {
          setActionError(`${remoteActionLabel(action)}尚未确认：${errorText(problem)}`);
        }
      } finally {
        setDelivering((current) => (current?.requestId === requestId ? null : current));
        if (sameRemoteTarget(target, routeTargetRef.current)) setBusy((current) => (current === 'action' ? '' : current));
      }
    },
    [applyStatus, call, gate],
  );

  const send = useCallback(
    async ({ text, requestId }) => {
      const value = String(text ?? '').trim();
      const target = routeTargetRef.current;
      if (!value || !target) return;
      // requestId 是幂等键：重试用同一个，对端据此去重，不会跑两轮
      const id = requestId || newRequestId();
      setBusy('send');
      setActionError('');
      setRetry(null);
      writeDraft('');
      const token = gate.begin();
      try {
        const next = await call('remoteSend', { ...target, text: value, requestId: id });
        applyStatus(token, next);
      } catch (problem) {
        // 没送出去：这句话还给**它本来那条会话**的草稿（`writeDraft` 记的是发起时的键），
        // 而不是现在正开着的那条；人已经切走了就只留草稿，不在界面上报这一条。
        writeDraft(value);
        if (sameRemoteTarget(target, routeTargetRef.current)) {
          setRetry({ requestId: id, text: value, ...target });
          setActionError(errorText(problem));
        }
      } finally {
        if (sameRemoteTarget(target, routeTargetRef.current)) setBusy((current) => (current === 'send' ? '' : current));
      }
    },
    [applyStatus, call, gate, writeDraft],
  );

  const abort = useCallback(async () => {
    const target = routeTargetRef.current;
    // 中止的是**这条会话正在跑的那一轮**：id 取对端确认过的 `pending`
    const requestId = current?.unconfirmedRequestId || remoteTurnRequestId(current);
    if (!target || !requestId) return;
    setBusy('abort');
    setActionError('');
    const token = gate.begin();
    try {
      applyStatus(token, await call('remoteAbort', { ...target, requestId }));
    } catch (problem) {
      if (sameRemoteTarget(target, routeTargetRef.current)) setActionError(errorText(problem));
    } finally {
      if (sameRemoteTarget(target, routeTargetRef.current)) setBusy('');
    }
  }, [applyStatus, call, current, gate]);

  const answer = useCallback(
    async ({ optionIds, custom, cancelled }) => {
      const target = routeTargetRef.current;
      const ask = current?.ask;
      // 回答挂在这一轮上：`pending` 是执行端已确认的轮次 id
      const requestId = remoteTurnRequestId(current);
      if (!target || !ask?.id || !requestId || answering) return;
      setAnswering(true);
      setActionError('');
      const token = gate.begin();
      try {
        const next = await call('remoteAnswer', {
          ...target,
          requestId,
          askId: ask.id,
          optionIds: Array.isArray(optionIds) ? optionIds : [],
          custom: custom ?? '',
          ...(cancelled === true ? { cancelled: true } : {}),
        });
        if (!sameRemoteTarget(target, routeTargetRef.current)) return;
        applyStatus(token, next);
        // A successful send is a relay receipt. Only B's next Ask snapshot resolves the card.
        if (!next?.ready || next?.error) {
          setAnswering(false);
          setActionError(next?.error || '正在等待执行端确认回答');
        }
      } catch (problem) {
        if (sameRemoteTarget(target, routeTargetRef.current)) {
          setAnswering(false);
          setActionError(errorText(problem));
        }
      }
    },
    [applyStatus, answering, call, current, gate],
  );

  const askActivity = useCallback(
    ({ askId, active }) => {
      const target = routeTargetRef.current;
      const requestId = remoteTurnRequestId(current);
      if (!target || !askId || !requestId) return;
      const token = gate.begin();
      void call('remoteAskActivity', { ...target, requestId, askId, editing: active === true })
        .then((next) => applyStatus(token, next))
        .catch(() => {});
    },
    [applyStatus, call, current, gate],
  );

  const makeCode = useCallback(async () => {
    setBusy('code');
    setNotice('');
    setActionError('');
    try {
      const result = await call('remotePairCode', {});
      const code = typeof result?.code === 'string' ? result.code : '';
      // 配对码属于选择面：人已经进到某条会话里时，这句提示不该盖到那边
      if (routeRef.current.conversationId) return;
      setOwnCode(code);
      setNotice(code ? '配对码只出现这一次：现在告诉另一台电脑，让它填进「配对」。' : '');
    } catch (problem) {
      if (!routeRef.current.conversationId) setActionError(errorText(problem));
    } finally {
      setBusy('');
    }
  }, [call]);

  const copyCode = useCallback(async () => {
    if (!ownCode) return;
    try {
      await navigator.clipboard.writeText(ownCode);
      setNotice('配对码已复制');
    } catch {
      setNotice('复制失败，请手动抄下这串码');
    }
  }, [ownCode]);

  const pair = useCallback(async () => {
    const deviceId = invite.deviceId;
    const code = invite.code.trim();
    if (!deviceId) {
      setActionError('先选一台电脑，再填它给你的配对码');
      return;
    }
    if (!code) {
      setActionError('填上那台电脑显示的配对码');
      return;
    }
    setBusy('pair');
    setActionError('');
    try {
      const result = await call('remotePair', { deviceId, code });
      if (result?.ok !== true) throw new Error('配对没有成功，确认配对码还在有效期内');
      // 人已经进到某条会话里：这句属于选择面，不往那边盖
      if (routeRef.current.conversationId) return;
      setInvite({ deviceId: '', code: '' });
      setNotice('配上了，现在可以选它的目录');
      await reloadCatalog();
    } catch (problem) {
      if (!routeRef.current.conversationId) setActionError(errorText(problem));
    } finally {
      setBusy('');
    }
  }, [call, invite, reloadCatalog]);

  const revoke = useCallback(
    async (deviceId) => {
      setBusy(`revoke:${deviceId}`);
      setActionError('');
      try {
        const result = await call('remoteRevoke', { deviceId });
        if (result?.ok !== true) throw new Error('撤销没有成功');
        if (routeRef.current.conversationId) return;
        setConfirmRevoke('');
        setNotice('这台电脑的配对已撤销');
        await reloadCatalog();
      } catch (problem) {
        if (!routeRef.current.conversationId) setActionError(errorText(problem));
      } finally {
        setBusy('');
      }
    },
    [call, reloadCatalog],
  );

  const deviceRows = useMemo(() => remoteDeviceRows(catalog), [catalog]);
  const recent = useMemo(() => remoteRecentsFor(catalog?.recent), [catalog]);
  const serving = catalog?.serving ?? null;
  const ask = useMemo(() => remoteAskForDock(current?.ask), [current?.ask]);
  const AskDock = api?.ui?.AskDock ?? null;

  // 菜单里的每一项都按「菜单打开时的那条会话」判定：换过会话之后旧状态一律不认
  const actionItems = useMemo(
    () => remoteActionItems(current, menu?.target.conversationId || conversationId),
    [conversationId, current, menu],
  );
  const operation = useMemo(() => remoteOperation(current), [current]);
  const deliveringHere = sameRemoteTarget(delivering, routeTarget) ? delivering : null;
  const { text: operationLine, tone: operationTone } = useMemo(
    () => remoteOperationLine({ delivering: deliveringHere, operation }),
    [deliveringHere, operation],
  );

  const resume = useCallback(
    (row) => void openConversation({ deviceId: row.deviceId, cwd: row.cwd, conversationId: row.conversationId }),
    [openConversation],
  );

  if (!conversationId) {
    return (
      <div className="cloud-sync-page cloud-sync-remote-page">
        <header className="cloud-sync-head">
          <div className="cloud-sync-head-main">
            <Monitor size={18} />
            <div>
              <h1>远程工作区</h1>
              <p className="cloud-sync-sub">选一台电脑和它授权的目录，那句话在那台机器上跑</p>
            </div>
          </div>
          <div className="cloud-sync-actions">
            <Button size="compact" variant="ghost" disabled={Boolean(busy)} onClick={() => void reloadCatalog()}>
              <RefreshCw size={14} /> 刷新
            </Button>
            <Button size="compact" variant="ghost" onClick={closeSurface}>
              <ChevronLeft size={14} /> {closeLabel}
            </Button>
          </div>
        </header>

        {actionError ? <p className="cloud-sync-error">{actionError}</p> : null}
        {catalogError ? <p className="cloud-sync-error">{catalogError}</p> : null}
        {notice ? <p className="cloud-sync-notice">{notice}</p> : null}

        {lastRemote?.conversationId && lastRemote.deviceId && lastRemote.cwd ? (
          <section className="cloud-sync-remote-last">
            <span className="cloud-sync-remote-last-label">上次的会话</span>
            <span className="cloud-sync-remote-last-title" title={lastRemote.conversationId}>
              {recent.find((row) => row.conversationId === lastRemote.conversationId)?.title || '刚才那条远程会话'}
            </span>
            <code title={lastRemote.cwd}>{lastRemote.cwd}</code>
            <span className="cloud-sync-spacer" aria-hidden="true" />
            <Button
              size="compact"
              disabled={Boolean(busy)}
              onClick={() => void openConversation({ ...lastRemote, conversationId: lastRemote.conversationId })}
            >
              继续上次
            </Button>
          </section>
        ) : null}

        {recent.length ? (
          <section className="cloud-sync-remote-recents-section">
            <h2>最近的远程对话</h2>
            <div className="cloud-sync-remote-recents">
              {recent.slice(0, 12).map((row) => (
                <button
                  key={row.conversationId}
                  type="button"
                  className="cloud-sync-remote-recent"
                  disabled={Boolean(busy)}
                  title={`${row.cwd} · ${row.conversationId}`}
                  onClick={() => resume(row)}
                >
                  <span className="cloud-sync-remote-recent-title">{row.title || '未命名会话'}</span>
                  <span className="cloud-sync-remote-recent-meta">
                    {row.deviceName || row.deviceId} · {remoteShortPath(row.cwd)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <section className="cloud-sync-remote-list">
          <h2>可用的电脑</h2>
          {deviceRows.length === 0 ? (
            <p className="cloud-sync-remote-empty">
              还没有别的电脑。在另一台机器上填同一个服务地址和口令，再到它的插件设置里勾上「允许被远程操作的目录」，
              然后在那边生成一个配对码，回到这边填进下面的「配对」。
            </p>
          ) : null}
          {deviceRows.map((device) => (
            <DeviceSection
              key={device.deviceId}
              device={device}
              recent={remoteRecentsFor(catalog?.recent, device.deviceId)}
              busy={busy}
              onInvite={() => setInvite((previous) => ({ ...previous, deviceId: device.deviceId }))}
              onNew={(cwd) => void openConversation({ deviceId: device.deviceId, cwd })}
              onResume={(cwd, id) => void openConversation({ deviceId: device.deviceId, cwd, conversationId: id })}
            />
          ))}
        </section>

        <section className="cloud-sync-remote-pair">
          <h2>
            <Link2 size={15} /> 配对
          </h2>
          <p className="cloud-sync-remote-hint">
            配对码由「要被执行的那台电脑」生成（下面的「这台电脑」那一块），一次性有效，只通过可信的通路告诉这边。
            配对之后这台机器才能真正进到它的目录里干活；撤销同样是立刻生效的。
          </p>
          <div className="cloud-sync-remote-pair-form">
            <SelectMenu
              size="compact"
              value={invite.deviceId}
              ariaLabel="要配对的电脑"
              placeholder="选择电脑…"
              options={deviceRows.map((device) => ({ value: device.deviceId, label: device.name }))}
              onChange={(deviceId) => setInvite((previous) => ({ ...previous, deviceId }))}
            />
            <Input
              value={invite.code}
              placeholder="它给你的配对码"
              aria-label="配对码"
              onChange={(value) => setInvite((previous) => ({ ...previous, code: String(value) }))}
              onPressEnter={() => void pair()}
            />
            <Button size="compact" disabled={Boolean(busy)} onClick={() => void pair()}>
              配对
            </Button>
          </div>
        </section>

        <section className="cloud-sync-remote-serve">
          <h2>
            <Server size={15} /> 这台电脑（执行端）
          </h2>
          <p className="cloud-sync-remote-hint">
            已配对的电脑可以在这些项目中运行任务。通过插件设置中的「允许被远程操作的目录」选择项目。
          </p>
          {(serving?.workspaces ?? []).length === 0 ? (
            <p className="cloud-sync-remote-empty">没有授权任何目录——现在这台电脑不接受远程操作。</p>
          ) : (
            <ul className="cloud-sync-remote-auth-list">
              {(serving?.workspaces ?? []).map((cwd) => (
                <li key={cwd} className="cloud-sync-remote-auth-row">
                  <code title={cwd}>{cwd}</code>
                </li>
              ))}
            </ul>
          )}
          <div className="cloud-sync-remote-serve-peer">
            <span>已配对的控制端：</span>
            {(serving?.peers ?? []).length === 0 ? (
              <em>还没有</em>
            ) : (
              <span className="cloud-sync-remote-peers">
                {(serving?.peers ?? []).map((peer) => (
                  <span key={peer.deviceId} className="cloud-sync-remote-peer-tag">
                    {peer.name || peer.deviceId.slice(0, 8)}
                    <button
                      type="button"
                      title={`断开 ${peer.name || peer.deviceId}`}
                      aria-label={`断开 ${peer.name || peer.deviceId}`}
                      disabled={Boolean(busy)}
                      onClick={() => setConfirmRevoke(peer.deviceId)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </span>
                ))}
              </span>
            )}
          </div>
          {confirmRevoke && (serving?.peers ?? []).some((peer) => peer.deviceId === confirmRevoke) ? (
            <div className="cloud-sync-remote-confirm">
              <span>断开这个控制端？它之后要重新配对才能进来。</span>
              <Button size="compact" variant="ghost" onClick={() => setConfirmRevoke('')}>
                取消
              </Button>
              <Button size="compact" variant="danger" onClick={() => void revoke(confirmRevoke)}>
                断开
              </Button>
            </div>
          ) : null}
          <div className="cloud-sync-actions">
            <Button size="compact" variant="ghost" onClick={() => void launcher?.configure?.().catch((problem) => setActionError(errorText(problem)))}>
              工作区设置
            </Button>
            <Button size="compact" disabled={Boolean(busy) || !serving?.workspaces?.length} onClick={() => void makeCode()}>
              <Link2 size={13} /> 生成配对码
            </Button>
            {ownCode ? (
              <>
                <code className="cloud-sync-remote-code">{ownCode}</code>
                <Button size="compact" variant="ghost" onClick={() => void copyCode()}>
                  <Copy size={13} /> 复制
                </Button>
              </>
            ) : null}
          </div>
          {serving?.error ? <p className="cloud-sync-error">{serving.error}</p> : null}
        </section>
      </div>
    );
  }

  /*
   * 路由本身有问题时先解决它：地址里缺电脑 / 目录，或者同一条会话已经指向另一个目录
   * （服务端把老会话按新目录重放）。这两种情况下什么都不显示、也不许发——把话发给一条
   * 「不确定是哪条」的会话，比停下来更糟。
   */
  const routeBlock = !routeTarget
    ? '这条链接里缺少电脑或目录，回到设备列表重新选一条'
    : routeConflict
      ? routeConflictText(routeConflict)
      : '';
  /*
   * 没有问答界面就不许发：这一轮随时可能停在「等你做一个选择」上，而那个卡片只能由
   * 宿主提供（`api.ui.AskDock`，整页与浮窗都给了）。真出现这种宿主时，与其把话发进
   * 一个没人能回答的会话、让对端一直挂着，不如直接说清楚去哪儿发。
   */
  const sendBlock =
    routeBlock || (!AskDock ? '这个窗口没有问答界面，去 Mica 主窗口的远程工作区发' : remoteSendBlock(current));
  const awaiting = remoteAwaitingConfirmation(current);
  const running = Boolean(current?.pending) && !awaiting;

  return (
    <div className="cloud-sync-chat">
      <header className="cloud-sync-chat-head">
        <Button
          size="compact"
          variant="ghost"
          title="返回设备列表"
          ariaLabel="返回设备列表"
          onClick={() => {
            setActionError('');
            setNotice('');
            onRoute({ view: REMOTE_VIEW });
          }}
        >
          <ChevronLeft size={14} />
        </Button>
        <div className="cloud-sync-chat-target">
          <span
            className={`cloud-sync-dot cloud-sync-dot-${current?.peerOnline ? 'ok' : 'error'}`}
            aria-hidden="true"
          />
          <span className="cloud-sync-chat-machine">{current?.deviceName || route.deviceId}</span>
          <code className="cloud-sync-chat-cwd" title={remoteTargetLabel(current) || route.cwd}>
            {current?.cwd || route.cwd}
          </code>
        </div>
        <span className="cloud-sync-chat-title" title={current?.title || ''}>
          {current?.title || '远程会话'}
        </span>
        <div className="cloud-sync-actions">
          <Button
            size="compact"
            variant="ghost"
            className="cloud-sync-menu-trigger"
            title="远程动作：Commit 与三种压缩都在那台电脑上执行（对话区右键也是这份菜单）"
            ariaLabel="远程动作"
            disabled={busy === 'action' || Boolean(routeBlock)}
            onClick={(event) => {
              if (menu) {
                closeActionMenu();
                return;
              }
              const rect = event.currentTarget?.getBoundingClientRect?.();
              openActionMenu(rect ? { x: rect.right - 236, y: rect.bottom + 6 } : { x: 8, y: 8 });
            }}
          >
            <Ellipsis size={14} />
          </Button>
          <Button
            size="compact"
            variant="ghost"
            disabled={busy === 'refresh'}
            title="向那台电脑要一份最新状态"
            onClick={() => void refreshConversation()}
          >
            <RefreshCw size={14} />
          </Button>
          <Button size="compact" variant="ghost" onClick={closeSurface}>
            <ChevronLeft size={14} /> {closeLabel}
          </Button>
        </div>
      </header>

      <div className="cloud-sync-chat-bar">
        <span className={`cloud-sync-chat-state${current?.peerOnline === false || current?.error ? ' is-bad' : ''}`}>
          {remoteStatusText(current)}
        </span>
        {current?.sessionId ? (
          <span className="cloud-sync-chat-session" title={current.sessionId}>
            会话 {String(current.sessionId).slice(0, 8)}
          </span>
        ) : null}
        <span className="cloud-sync-chat-note">这一轮用的是那台电脑的模型与工具</span>
      </div>

      {pollError ? (
        <div className="cloud-sync-chat-error" role="alert">
          <span>{pollError}</span>
          {/* 一直拿不到状态（例如执行端说这条会话的目录/机器对不上）时给一条出路 */}
          {current ? null : (
            <Button size="compact" variant="ghost" onClick={() => onRoute({ view: REMOTE_VIEW })}>
              重新选择
            </Button>
          )}
        </div>
      ) : null}

      {routeConflict || !routeTarget ? (
        <div className="cloud-sync-chat-error" role="alert">
          <span>{routeBlock}</span>
          <Button size="compact" variant="ghost" onClick={() => onRoute({ view: REMOTE_VIEW })}>
            重新选择
          </Button>
        </div>
      ) : null}

      {operationLine ? (
        <div className={`cloud-sync-chat-op is-${operationTone || 'busy'}`} role="status" aria-live="polite">
          {operationTone === 'busy' ? <span className="cloud-sync-chat-pulse" aria-hidden="true" /> : null}
          <span className="cloud-sync-chat-op-text" title={operationLine}>
            {operationLine}
          </span>
        </div>
      ) : null}

      <div
        className="cloud-sync-chat-stream"
        ref={streamBoxRef}
        onContextMenu={(event) => {
          event.preventDefault();
          // 这块界面可能盖在别的层里：右键属于远程会话，不要冒泡成宿主那份（本机会话的）
          // 菜单——那里的 Commit / Fork / Clear 没有一样对这条远程对话成立
          event.stopPropagation();
          openActionMenu({ x: event.clientX, y: event.clientY });
        }}
        onScroll={() => {
          const box = streamBoxRef.current;
          if (!box) return;
          stickRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
        }}
      >
        {rows.length === 0 ? (
          <p className="cloud-sync-remote-empty">
            {current?.pending ? '那一轮还在跑…' : '还没有消息。说一句话，那台电脑就开始干活了。'}
          </p>
        ) : null}
        {rows.map((row) => (
          <RemoteRow key={row.key} row={row} />
        ))}
      </div>

      {awaiting ? (
        <div className="cloud-sync-chat-wait" role="status" aria-live="polite">
          <span className="cloud-sync-chat-pulse" aria-hidden="true" />
          {current.stopRequested ? '已请求停止，等待执行端确认结果…' : '等待执行端确认这句话…'}
          {current.unconfirmedRequestId && !current.stopRequested ? (
            <Button size="compact" variant="ghost" disabled={busy === 'abort'} onClick={() => void abort()}>请求停止</Button>
          ) : null}
        </div>
      ) : null}

      {AskDock && ask ? (
        <div className="cloud-sync-chat-dock">
          <AskDock
            ask={ask}
            submitting={answering}
            onSubmit={(payload) => void answer(payload)}
            onCancel={() => void answer({ optionIds: [], custom: '', cancelled: true })}
            onActivity={askActivity}
          />
        </div>
      ) : null}

      {actionError ? (
        <div className="cloud-sync-chat-error">
          <span>{actionError}</span>
          {sameRemoteTarget(retry, routeTarget) ? (
            <Button size="compact" variant="ghost" onClick={() => void send(retry)}>
              重试
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="cloud-sync-chat-input">
        <textarea
          value={draft}
          rows={2}
          placeholder={sendBlock || '在这台电脑上做点什么（回车发送，Shift+回车换行）'}
          onChange={(event) => writeDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing) return;
            if (!draft.trim() || sendBlock) return;
            event.preventDefault();
            void send({ text: draft });
          }}
        />
        <div className="cloud-sync-chat-send">
          {running ? (
            <Button size="compact" variant="ghost" disabled={busy === 'abort' || !current?.ready || !current?.peerOnline} onClick={() => void abort()}>
              <Square size={13} /> 中止
            </Button>
          ) : (
            <Button
              size="compact"
              disabled={Boolean(sendBlock) || !draft.trim() || busy === 'send'}
              title={sendBlock || '发送（回车）'}
              onClick={() => void send({ text: draft })}
            >
              <Send size={13} /> 发送
            </Button>
          )}
        </div>
      </div>
      {sendBlock ? <p className="cloud-sync-chat-block">{sendBlock}</p> : null}

      {menu ? (
        <RemoteActionMenu
          x={menu.x}
          y={menu.y}
          target={menu.target}
          items={actionItems}
          busy={busy === 'action'}
          onRun={(action) => void runAction(action, menu.target)}
          onClose={closeActionMenu}
        />
      ) : null}
    </div>
  );
}

/** 四个动作各自的图标（与本机会话菜单里同名动作同一套语义）。 */
const ACTION_ICONS = {
  commit: <GitCommit size={13} />,
  'compact-quick': <Eraser size={13} />,
  'compact-model': <Sparkles size={13} />,
  'compact-handoff': <NotebookPen size={13} />,
};

/**
 * 远程动作菜单（对话区右键 / 头部的「⋯」共用这一份）。
 *
 * 第一行是**打开菜单那一刻**的目标：哪台机器、哪个目录。菜单开着的时候路由可能已经换了
 * 会话，所以这行不跟着现在的路由走——它说的就是「这一下会发给谁」。
 *
 * 每一项都不在这台机器上做：菜单只发一句请求，结果由 `status.operation` 那一行说。
 * 能不能点、为什么不能点全在 `remote-workspace.js`（纯函数 + 单测），这里只画。
 */
export function RemoteActionMenu({ x, y, target, items, busy, onRun, onClose }) {
  return (
    <MenuList
      className="cloud-sync-menu"
      style={{ left: `${x}px`, top: `${y}px` }}
      autoFocus
      onClose={onClose}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="cloud-sync-menu-target">
        <span className="cloud-sync-menu-machine">{target.machine}</span>
        <code className="cloud-sync-menu-cwd" title={target.cwd}>
          {target.cwd}
        </code>
      </div>
      <p className="cloud-sync-menu-note">这些动作在那台电脑上执行</p>
      <MenuSeparator />
      {items.map((item) => (
        <MenuItem
          key={item.id}
          icon={ACTION_ICONS[item.id]}
          disabled={item.disabled || Boolean(busy)}
          title={item.reason || `${item.label}：在 ${target.machine} 上执行`}
          onClick={() => onRun(item.id)}
        >
          {item.label}
        </MenuItem>
      ))}
    </MenuList>
  );
}

/**
 * 一条对话行。
 *
 * 这里**只画纯文字**：执行端说的路径（`/Users/me/work/x.ts`）是那台机器上的路径，在这台
 * 机器上既不存在也不该被点开——所以不挂 Markdown / 路径链接 / 打开文件动作，正文按
 * `white-space: pre-wrap` 原样排。命令、思考、状态各用自己的样式，不借本机对话的组件。
 */
function RemoteRow({ row }) {
  if (row.kind === 'agent') {
    return (
      <div className="cloud-sync-row cloud-sync-row-agent">
        <span className="cloud-sync-row-text">{row.text}</span>
      </div>
    );
  }
  if (row.kind === 'user') {
    return (
      <div className="cloud-sync-row cloud-sync-row-user">
        <span className="cloud-sync-row-text">{row.text}</span>
      </div>
    );
  }
  if (row.kind === 'command') {
    return (
      <div className="cloud-sync-row cloud-sync-row-command">
        <code className="cloud-sync-row-text">{row.text}</code>
        {row.sub ? <span className="cloud-sync-row-sub">{row.sub}</span> : null}
      </div>
    );
  }
  if (row.kind === 'reasoning') {
    return (
      <div className="cloud-sync-row cloud-sync-row-reasoning">
        <span className="cloud-sync-row-text">{row.text}</span>
      </div>
    );
  }
  if (row.kind === 'done') {
    return (
      <div className="cloud-sync-row cloud-sync-row-done">
        <span className="cloud-sync-row-text">{row.text}</span>
      </div>
    );
  }
  if (row.kind === 'error') {
    return (
      <div className="cloud-sync-row cloud-sync-row-error">
        <AlertCircle size={13} />
        <span className="cloud-sync-row-text">{row.text}</span>
        {row.sub ? <span className="cloud-sync-row-sub">{row.sub}</span> : null}
      </div>
    );
  }
  return (
    <div className="cloud-sync-row cloud-sync-row-notice">
      <span className="cloud-sync-row-text">{row.text}</span>
    </div>
  );
}

/** 一台电脑那段：授权目录、同目录下的多条最近对话、配对 / 撤销。 */
function DeviceSection({
  device,
  recent,
  busy,
  onInvite,
  onNew,
  onResume,
}) {
  return (
    <article className="cloud-sync-device">
      <header className="cloud-sync-device-head">
        <span className={`cloud-sync-dot cloud-sync-dot-${device.online ? 'ok' : 'error'}`} aria-hidden="true" />
        <strong className="cloud-sync-device-name">{device.name}</strong>
        <span className="cloud-sync-device-meta">
          {device.online ? '在线' : '不在线'}
          {device.paired ? ` · ${device.workspaces.length} 个目录` : ' · 未配对'}
        </span>
        <span className="cloud-sync-spacer" aria-hidden="true" />
        {!device.paired && (
          <Button size="compact" variant="ghost" onClick={onInvite}>
            <Link2 size={13} /> 填配对码
          </Button>
        )}
      </header>

      {device.paired ? (
        device.workspaces.length === 0 ? (
          <p className="cloud-sync-remote-empty">
            正在等待这台电脑的工作区列表。可以在对方的 Cloud Sync 设置中选择允许远程操作的目录。
          </p>
        ) : (
          <div className="cloud-sync-dirs">
            {device.workspaces.map((cwd) => {
              const same = recent.filter((row) => row.cwd === cwd);
              return (
                <div key={cwd} className="cloud-sync-dir">
                  <div className="cloud-sync-dir-head">
                    <span className="cloud-sync-dir-name" title={cwd}>
                      {remoteShortPath(cwd)}
                    </span>
                    <code className="cloud-sync-dir-path" title={cwd}>
                      {cwd}
                    </code>
                    <span className="cloud-sync-spacer" aria-hidden="true" />
                    <Button
                      size="compact"
                      title={device.online ? '在这个目录里开一条新会话' : '那台电脑不在线'}
                      disabled={!device.online || Boolean(busy)}
                      onClick={() => onNew(cwd)}
                    >
                      <Plus size={13} /> 新对话
                    </Button>
                  </div>
                  {same.length ? (
                    <div className="cloud-sync-dir-recents">
                      {same.map((row) => (
                        <button
                          key={row.conversationId}
                          type="button"
                          className="cloud-sync-dir-recent"
                          // 离线也能点开：读的是这台机器上缓存的最后一份状态，只是发不出去
                          disabled={Boolean(busy)}
                          title={`${row.title || '未命名会话'} · ${device.online ? row.conversationId : '离线，看的是缓存'}`}
                          onClick={() => onResume(cwd, row.conversationId)}
                        >
                          {row.title || '未命名会话'}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="cloud-sync-dir-empty">这个目录还没有远程会话</p>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : null}
    </article>
  );
}

/* ------------------------------------------------------------------ 输入框入口 */

let summaryCache = { at: 0, value: null };

/** 输入框那一枚只在挂载时看一眼设备数：一分钟内复用，不在聊天里常驻轮询。 */
async function loadRemoteSummary(api) {
  if (Date.now() - summaryCache.at < 60_000) return summaryCache.value;
  const request = api?.launcher?.request;
  if (typeof request !== 'function') return null;
  try {
    const rows = remoteDeviceRows(await request('remoteDevices', {}));
    const value = {
      paired: rows.filter((row) => row.paired).length,
      online: rows.filter((row) => row.paired && row.online).length,
    };
    summaryCache = { at: Date.now(), value };
    return value;
  } catch {
    return null;
  }
}

/**
 * 输入框动作区里的那一枚：日常聊天的入口。
 *
 * 点一下打开远程工作区的选择面（`api.openPage`）——不是把对话埋进卡片里：那边要宽度
 * 放正文、放选择题，而且它是一条**真的会话**，用户会想在里面多待一会儿。选择面第一块
 * 就是「上次的会话 / 最近的远程对话」，所以「回到刚才那条」是一次点击；返回本机就走
 * 页面自己的「切回本机」，原来的对话还在。
 *
 * 宿主里不出现插件名：宿主只提供「按 id 打开我的整页」，这个名字是本文件自己说的。
 */
export function Composer({ api, isMobile }) {
  const [summary, setSummary] = useState(() => summaryCache.value);
  useEffect(() => {
    let alive = true;
    void loadRemoteSummary(api).then((next) => {
      if (alive && next) setSummary(next);
    });
    return () => {
      alive = false;
    };
  }, [api]);
  const online = summary?.online ?? 0;
  const open = () => {
    // 浮窗宿主没有整页这一层（那里的窗口是同步状态）；退到它，入口仍在状态页上
    if (api?.openPage?.({ search: { view: REMOTE_VIEW } })) return;
    void api?.launcher?.show?.()?.catch?.(() => {});
  };
  const label = isMobile ? '' : '设备';
  const title = lastRemote?.conversationId
    ? '远程工作区 · 回到刚才那条会话'
    : online
      ? `远程工作区 · ${online} 台在线`
      : '远程工作区 · 在另一台电脑上干活';
  return (
    <button type="button" className="cloud-sync-chip" title={title} aria-label={title} onClick={open}>
      <Monitor size={13} />
      {label ? <span>{label}</span> : null}
      {online ? <span className="cloud-sync-chip-badge">{online}</span> : null}
    </button>
  );
}

export default Page;
