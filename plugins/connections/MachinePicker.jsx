import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input } from '@mica-config-ui/web';
import { ChevronDown, LoaderCircle, Monitor } from 'lucide-react';
import { emptyPeerStore, findPeer, normalizePeerStore, runtimePeerRows } from './peers';
import { createPeerPersistence } from './persistence';
import { openConnection, probeConnection } from './runtime';
import { runtimeLabel } from '@packages/mica-web-shared/index.js';

function addressLabel(peer) {
  return peer.note || runtimeLabel(peer.url) || peer.url;
}

/**
 * Composer control for choosing which already-connected Mica runtime to open.
 * It deliberately changes the window, not the current turn: drafts, files and
 * the running session remain owned by the current runtime.
 */
export function Composer({ api, QuickPickDialog }) {
  const anchorRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [store, setStore] = useState(emptyPeerStore);
  const [localHost, setLocalHost] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const persistence = useMemo(() => createPeerPersistence(api.client ?? api), [api]);
  const current = api.currentHost();
  const currentEntry = findPeer(store, current);
  const peers = useMemo(() => runtimePeerRows(current, store, localHost || undefined), [current, localHost, store]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return peers;
    return peers.filter((peer) => `${addressLabel(peer)} ${peer.url}`.toLocaleLowerCase().includes(needle));
  }, [peers, query]);

  useEffect(() => {
    let alive = true;
    void persistence
      .load()
      .then((next) => alive && setStore(normalizePeerStore(next)))
      .catch(() => {});
    if (api.client) {
      void api.client
        .context()
        .then((context) => alive && setLocalHost(context?.localHost || ''))
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [api, persistence]);

  const select = async (url) => {
    if (busy) return;
    setBusy(url);
    setError('');
    try {
      const result = await probeConnection(api, url);
      await openConnection(api, result.url);
      setOpen(false);
      setQuery('');
    } catch (caught) {
      setError(caught?.message || String(caught));
    } finally {
      setBusy('');
    }
  };

  const title = currentEntry?.note || runtimeLabel(current) || '当前电脑';
  return (
    <div className="relative flex min-w-0 items-center">
      <Button
        ref={anchorRef}
        variant="ghost"
        disabled={busy !== ''}
        title={`运行电脑：${title}`}
        aria-label={`运行电脑：${title}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {busy ? <LoaderCircle size={13} className="animate-spin" /> : <Monitor size={13} />}
        <span className="max-w-32 truncate">{title}</span>
        <ChevronDown size={12} />
      </Button>
      {open && (
        <QuickPickDialog
          title="选择运行电脑"
          icon={<Monitor size={14} />}
          anchorRef={anchorRef}
          portal
          onBackdrop={() => !busy && setOpen(false)}
          className="w-80"
        >
          <div className="p-2">
            <Input
              autoFocus
              value={query}
              placeholder="搜索已连接的 Mica"
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !busy) setOpen(false);
              }}
            />
          </div>
          <div className="max-h-60 overflow-auto px-1 pb-1" role="listbox" aria-label="已连接的运行电脑">
            {filtered.length ? (
              filtered.map((peer) => (
                <button
                  key={peer.url}
                  type="button"
                  role="option"
                  disabled={Boolean(busy)}
                  className="quick-pick-row mica-picker-row w-full text-left"
                  onClick={() => void select(peer.url)}
                >
                  {busy === peer.url ? <LoaderCircle size={13} className="animate-spin" /> : <Monitor size={13} />}
                  <span className="min-w-0 flex-1">
                    <span className="mica-picker-label block truncate">{addressLabel(peer)}</span>
                    <span className="mica-picker-meta block truncate">{peer.url}</span>
                  </span>
                </button>
              ))
            ) : (
              <div className="px-2 py-3 text-xs text-fg-muted">
                {peers.length ? '没有匹配的电脑' : '还没有其它已连接的 Mica 电脑'}
              </div>
            )}
          </div>
          {error && <div className="px-3 pb-2 text-xs text-danger">{error}</div>}
          <div className="flex items-center justify-between border-t border-line px-3 py-2 text-[11px] text-fg-muted">
            <span>只切换打开位置，不会发送当前草稿</span>
            <button type="button" className="text-fg-soft hover:text-fg-max" onClick={() => setOpen(false)}>
              关闭
            </button>
          </div>
        </QuickPickDialog>
      )}
    </div>
  );
}
