import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowDownToLine, ArrowUpFromLine, CheckCircle2, Cloud, HardDrive, RefreshCw, Server } from 'lucide-react';
import { Button } from '@mica-config-ui/web';
import './desktop.css';

/**
 * 同步状态页。
 *
 * 这一层只负责「把后端说的事实画出来」：读到什么就显示什么，不做乐观更新。同步本身
 * 全在同目录的 `launcher.js`——包括什么时候跑、跑多久、下一轮什么时候来。页面能做的
 * 只有三件事：立刻同步一次、测一下能不能连上、把游标重置（那是数据出问题时的救援）。
 */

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

export function Page({ api }) {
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
      setError(problem?.message || String(problem));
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
        setError(problem?.message || String(problem));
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
          <Button size="compact" variant="secondary" disabled={Boolean(busy)} onClick={() => void refresh()}>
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
          <Button size="compact" onClick={() => api?.onOpenPluginSettings?.('cloud-sync')}>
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

          <section className="cloud-sync-footer">
            <Button size="compact" variant="secondary" disabled={Boolean(busy)} onClick={() => void run('testConnection', 'test')}>
              {busy === 'test' ? '测试中…' : '测试连接'}
            </Button>
            <Button size="compact" variant="secondary" disabled={Boolean(busy)} onClick={() => void run('resetCursor', 'reset')}>
              {busy === 'reset' ? '重置中…' : '重置游标'}
            </Button>
            <Button size="compact" variant="text" onClick={() => api?.onOpenPluginSettings?.('cloud-sync')}>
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

export default Page;
