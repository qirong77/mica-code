import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input } from '@mica-config-ui/web';
import { LoaderCircle, Monitor, Server } from 'lucide-react';

function peerTitle(machine) {
  return machine.machineName || machine.label || machine.value || machine.machineId || '未命名电脑';
}

/**
 * 宿主没给悬停能力时（老入口、单测直接调用）只保留「点开」，不绑任何指针事件。
 * @param {Record<string, unknown>} _options 与宿主 `useHoverOpen` 同一份入参，这里用不上。
 */
function noHoverOpen(_options) {
  return { byHover: false, hoverProps: {} };
}

function currentRemoteMachineId() {
  try {
    return new URLSearchParams(globalThis.location?.search || '').get('remoteMachine')?.trim() || '';
  } catch {
    return '';
  }
}

export function selectableMachines(catalog, currentMachineId = '') {
  const currentName = typeof catalog?.currentMachineName === 'string'
    ? catalog.currentMachineName.trim().toLocaleLowerCase()
    : '';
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
        if (currentMachineId && machine.machineId === currentMachineId) return false;
        if (currentName && name.trim().toLocaleLowerCase() === currentName) return false;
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
export function Composer({ api, isMobile = false, QuickPickDialog, useHoverOpen = noHoverOpen }) {
  const anchorRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState({
    configured: false,
    currentMachineName: '',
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

  const remoteMachine = currentRemoteMachineId();
  const currentMachineName = catalog.currentMachineName;
  const machines = useMemo(
    () => selectableMachines(catalog, remoteMachine),
    [catalog, remoteMachine],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return machines;
    return machines.filter((machine) =>
      `${peerTitle(machine)} ${machine.online === false ? '离线' : '在线'}`
        .toLocaleLowerCase()
        .includes(needle),
    );
  }, [machines, query]);

  const remoteTarget = remoteMachine
    ? catalog.machines.find((machine) => machine.machineId === remoteMachine)
    : null;
  const title = remoteTarget ? peerTitle(remoteTarget) : currentMachineName || '当前电脑';

  const closePicker = () => {
    setQuery('');
    setOpen(false);
  };
  // 悬停预览与底栏的项目目录 / 分支选择器同一套规则（见 renderer/src/hover-open.js）：
  // 160ms 后展开、指针离开 600ms 后收起、焦点落进面板就交给用户。面板与判断都由宿主提供，
  // 插件只把按钮 ref 交出去。
  const hover = useHoverOpen({
    enabled: !isMobile && !busy,
    open,
    onOpen: () => {
      setOpen(true);
      void refresh();
    },
    onClose: closePicker,
    triggerRef: anchorRef,
  });

  const select = async (machine) => {
    const machineId = typeof machine?.machineId === 'string' ? machine.machineId.trim() : '';
    if (!machineId) {
      setError(`「${peerTitle(machine)}」没有可用的机器标识`);
      return;
    }
    if (machine.online === false) {
      setError(`「${peerTitle(machine)}」当前离线，请先在那台电脑上启动 Mica`);
      return;
    }
    if (busy) return;
    setBusy(machineId);
    setError('');
    try {
      const target = new URL('/', window.location.origin);
      target.searchParams.set('remoteMachine', machineId);
      if (api.client) await api.client.openWindow(target.toString());
      else await api.open(target.toString());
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
        {...hover.hoverProps}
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
      </Button>
      {open && (
        <QuickPickDialog
          title="选择运行电脑"
          icon={<Server size={14} />}
          anchorRef={anchorRef}
          portal
          onBackdrop={() => !busy && closePicker()}
          className="w-80"
        >
          <div className="quick-pick-machine-search p-2">
            <Input
              // 悬停预览展开时别把焦点从草稿里抢到搜索框：鼠标扫过按钮不该改变输入位置。
              autoFocus={!hover.byHover}
              value={query}
              placeholder="搜索会话服务里的电脑"
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !busy) closePicker();
              }}
            />
          </div>
          <div
            className="quick-pick-machine-list max-h-60 overflow-auto px-1 pb-1"
            role="listbox"
            aria-label="会话服务里的运行电脑"
          >
            {filtered.length ? (
              filtered.map((machine) => {
                const label = peerTitle(machine);
                // 只有服务端明确说离线才算离线（没有 relay 时列表里没有这个字段）。
                const online = machine.online !== false;
                return (
                  <button
                    key={machine.machineId || machine.machineName}
                    type="button"
                    role="option"
                    disabled={Boolean(busy)}
                    title={label}
                    className="quick-pick-row mica-picker-row w-full text-left"
                    onClick={() => void select(machine)}
                  >
                    {busy === machine.machineId ? (
                      <LoaderCircle size={13} className="shrink-0 animate-spin" />
                    ) : (
                      <Monitor size={13} className="shrink-0" />
                    )}
                    <span className="mica-picker-label flex-1 truncate">{label}</span>
                    {/* 一行一个选项：状态挤在行尾，省掉第二行；在线绿字，离线灰字。 */}
                    <span
                      className={`shrink-0 text-xs ${online ? 'text-success' : 'text-fg-muted'}`}
                    >
                      {online ? '在线' : '离线'}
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
          <div className="quick-pick-machine-foot flex items-center justify-between border-t border-line px-3 py-2 text-[11px] text-fg-muted">
            <span>通过会话服务中继运行；无需配置地址</span>
            <button
              type="button"
              className="quick-pick-machine-close text-fg-soft hover:text-fg-max"
              onClick={closePicker}
            >
              关闭
            </button>
          </div>
        </QuickPickDialog>
      )}
    </div>
  );
}
