import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input } from '@mica-config-ui/web';
import { ChevronDown, LoaderCircle, Monitor, Server } from 'lucide-react';
import { runtimeLabel } from '@packages/mica-web-shared/index.js';

function runtimeOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

function peerTitle(machine) {
  return machine.machineName || machine.label || machine.value || machine.machineId || '未命名电脑';
}

export function selectableMachines(catalog, currentHostValue) {
  const currentHost = runtimeOrigin(currentHostValue);
  const currentName = typeof catalog?.currentMachineName === 'string'
    ? catalog.currentMachineName.trim().toLocaleLowerCase()
    : '';
  const currentUrl = runtimeOrigin(catalog?.currentRuntimeUrl) || currentHost;
  return Array.isArray(catalog?.machines)
    ? catalog.machines.filter((machine) => {
        if (!machine || typeof machine !== 'object') return false;
        const name =
          typeof machine.machineName === 'string'
            ? machine.machineName
            : typeof machine.label === 'string'
              ? machine.label
              : typeof machine.value === 'string'
                ? machine.value
                : '';
        const url = typeof machine.runtimeUrl === 'string' ? runtimeOrigin(machine.runtimeUrl) : '';
        if (currentName && name.trim().toLocaleLowerCase() === currentName) return false;
        if (currentUrl && url === currentUrl) return false;
        return Boolean(machine.machineId || name);
      })
    : [];
}

/**
 * Account-level computer selector for the composer.
 *
 * The machine list comes from mica-server's Session Service registration. The
 * local Connections card is intentionally not involved: it remains a LAN
 * runtime address book, not the account's computer identity model.
 */
export function Composer({ api, QuickPickDialog }) {
  const anchorRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState({
    configured: false,
    currentMachineName: '',
    currentRuntimeUrl: '',
    machines: [],
  });
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const refresh = async () => {
    try {
      const next = await api.web.read('machines');
      setCatalog({
        configured: next?.configured === true,
        currentMachineName: typeof next?.currentMachineName === 'string' ? next.currentMachineName : '',
        currentRuntimeUrl: typeof next?.currentRuntimeUrl === 'string' ? next.currentRuntimeUrl : '',
        machines: Array.isArray(next?.machines) ? next.machines : [],
        ...(typeof next?.error === 'string' && next.error ? { error: next.error } : {}),
      });
      setError(typeof next?.error === 'string' ? next.error : '');
    } catch (caught) {
      setError(caught?.message || String(caught));
    }
  };

  useEffect(() => {
    void refresh();
  }, [api]);

  const currentHost = runtimeOrigin(api.currentHost?.());
  const currentMachineName = catalog.currentMachineName;
  const machines = useMemo(
    () => selectableMachines(catalog, currentHost),
    [catalog, currentHost],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return machines;
    return machines.filter((machine) =>
      `${peerTitle(machine)} ${machine.runtimeUrl || ''}`.toLocaleLowerCase().includes(needle),
    );
  }, [machines, query]);

  const title = currentMachineName || runtimeLabel(currentHost) || '当前电脑';

  const select = async (machine) => {
    const target = typeof machine?.runtimeUrl === 'string' ? machine.runtimeUrl.trim() : '';
    if (!target) {
      setError(`「${peerTitle(machine)}」还没有登记运行地址，请在那台电脑的 mica-server 设置里填写。`);
      return;
    }
    if (busy) return;
    setBusy(machine.machineId || target);
    setError('');
    try {
      const transport = api.client ?? api;
      const probed = await transport.probe(target);
      if (!probed?.ok) throw new Error(probed?.error || '连接失败');
      if (probed.kind !== 'runtime' || !probed.url) throw new Error('目标地址不是 Mica 运行时');
      if (probed.access === 'off') {
        throw new Error(
          `请在 ${probed.url} 的 Connections 中开启「局域网/公网可访问」并设置口令，再重试。`,
        );
      }
      if (api.client) await api.client.openWindow(probed.url);
      else await api.open(probed.url);
      setOpen(false);
      setQuery('');
    } catch (caught) {
      setError(caught?.message || String(caught));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="relative flex min-w-0 items-center">
      <Button
        ref={anchorRef}
        variant="ghost"
        disabled={busy !== ''}
        title={`运行电脑：${title}`}
        aria-label={`运行电脑：${title}`}
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void refresh();
        }}
      >
        {busy ? <LoaderCircle size={13} className="animate-spin" /> : <Server size={13} />}
        <span className="max-w-32 truncate">{title}</span>
        <ChevronDown size={12} />
      </Button>
      {open && (
        <QuickPickDialog
          title="选择运行电脑"
          icon={<Server size={14} />}
          anchorRef={anchorRef}
          portal
          onBackdrop={() => !busy && setOpen(false)}
          className="w-80"
        >
          <div className="p-2">
            <Input
              autoFocus
              value={query}
              placeholder="搜索会话服务里的电脑"
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !busy) setOpen(false);
              }}
            />
          </div>
          <div className="max-h-60 overflow-auto px-1 pb-1" role="listbox" aria-label="会话服务里的运行电脑">
            {filtered.length ? (
              filtered.map((machine) => {
                const target = runtimeOrigin(machine.runtimeUrl);
                return (
                  <button
                    key={machine.machineId || machine.machineName}
                    type="button"
                    role="option"
                    disabled={Boolean(busy)}
                    className="quick-pick-row mica-picker-row w-full text-left"
                    onClick={() => void select(machine)}
                  >
                    {busy === (machine.machineId || target) ? (
                      <LoaderCircle size={13} className="animate-spin" />
                    ) : (
                      <Monitor size={13} />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="mica-picker-label block truncate">{peerTitle(machine)}</span>
                      <span className="mica-picker-meta block truncate">
                        {target || '未登记运行地址'}
                      </span>
                    </span>
                  </button>
                );
              })
            ) : (
              <div className="px-2 py-3 text-xs text-fg-muted">
                {!catalog.configured
                  ? '先配置会话服务'
                  : machines.length
                    ? '没有匹配的电脑'
                    : '会话服务里还没有其它已登记的电脑'}
              </div>
            )}
          </div>
          {error && <div className="px-3 pb-2 text-xs text-danger">{error}</div>}
          <div className="flex items-center justify-between border-t border-line px-3 py-2 text-[11px] text-fg-muted">
            <span>来自会话服务的电脑登记；只切换打开位置</span>
            <button type="button" className="text-fg-soft hover:text-fg-max" onClick={() => setOpen(false)}>
              关闭
            </button>
          </div>
        </QuickPickDialog>
      )}
    </div>
  );
}
