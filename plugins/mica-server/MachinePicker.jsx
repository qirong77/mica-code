import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, clickCameFromTextSelection, Input, refocusPickerInputOnKeyDown, Switch as ConfigSwitch } from '@mica-config-ui/web';
import { LoaderCircle, Monitor, Server, Wifi } from 'lucide-react';

function peerTitle(machine) {
  return machine.machineName || machine.label || machine.value || machine.machineId || '未命名电脑';
}

/**
 * 宿主没给悬停能力时（老入口、单测直接调用）只保留「点开」，不绑任何指针事件。
 * @param {Record<string, unknown>} _options 与宿主 `useHoverOpen` 同一份入参，这里用不上。
 */
function noHoverOpen(_options) {
  return { byHover: false, hoverProps: {}, pin: () => {} };
}

function currentRemoteMachineId() {
  try {
    return new URLSearchParams(globalThis.location?.search || '').get('remoteMachine')?.trim() || '';
  } catch {
    return '';
  }
}

function currentRemoteMachineName() {
  try {
    return new URLSearchParams(globalThis.location?.search || '').get('remoteMachineName')?.trim() || '';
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
 * The machine list comes from mica-server's Session Service registration.
 * The LAN access switch at the bottom controls the runtime that serves this
 * page; it is not a second computer identity model.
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
  const inputRef = useRef(null);
  const machineListRef = useRef(null);
  // 电脑行上拖选过之后焦点停在行上：下一次键入时才还给搜索框（松手时 focus 会清掉选区）。
  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKey = (event) => {
      if (refocusPickerInputOnKeyDown(event, inputRef.current, machineListRef.current)) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  // 局域网访问策略属于页面所在的这台运行时（`api.access` 就是宿主的同一份策略）。
  // Web 页面也能读写：`plugin-host:access-*` 在服务端的 invoke 通道里同样注册。
  const canControlAccess = typeof api?.access?.get === 'function';
  const [access, setAccess] = useState(null);
  const [accessDraft, setAccessDraft] = useState('');
  const [accessBusy, setAccessBusy] = useState(false);
  const [accessError, setAccessError] = useState('');
  const [accessSaved, setAccessSaved] = useState(false);
  const accessWriting = useRef(false);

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

  const refreshAccess = async () => {
    if (!canControlAccess) return;
    try {
      const value = await api.access.get();
      setAccess(value);
      setAccessDraft(value?.password ?? '');
      setAccessError('');
    } catch (caught) {
      setAccessError(caught?.message || String(caught));
    }
  };

  useEffect(() => {
    if (!canControlAccess) return undefined;
    let alive = true;
    void api.access
      .get()
      .then((value) => {
        if (!alive) return;
        setAccess(value);
        setAccessDraft(value?.password ?? '');
      })
      .catch((caught) => {
        if (alive) setAccessError(caught?.message || String(caught));
      });
    return () => {
      alive = false;
    };
  }, [api, canControlAccess]);

  // 「已保存」只是确认，不是状态：一会儿自己收起来。
  useEffect(() => {
    if (!accessSaved) return undefined;
    const timer = setTimeout(() => setAccessSaved(false), 1800);
    return () => clearTimeout(timer);
  }, [accessSaved]);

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
  const title = remoteTarget
    ? peerTitle(remoteTarget)
    : remoteMachine
      ? currentRemoteMachineName() || `${remoteMachine.slice(0, 8)}…`
      : currentMachineName || '当前电脑';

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
      void refreshAccess();
    },
    onClose: closePicker,
    triggerRef: anchorRef,
  });
  // 悬停只是预览；点按钮把它钉住之后再把焦点交给搜索框，别让鼠标扫过就换掉输入位置。
  useEffect(() => {
    if (open && !hover.byHover) inputRef.current?.focus();
  }, [open, hover.byHover]);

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
      // 只是给那扇窗的标题与顶栏看的显示名，不参与任何权限判定。
      target.searchParams.set('remoteMachineName', peerTitle(machine));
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

  const patchAccess = async (next) => {
    if (!canControlAccess || accessWriting.current) return;
    accessWriting.current = true;
    const submittedDraft = accessDraft;
    setAccessBusy(true);
    setAccessSaved(false);
    setAccessError('');
    try {
      const written = await api.access.set(next);
      setAccess((previous) => ({ ...(previous ?? {}), ...written }));
      setAccessDraft((previous) =>
        previous === submittedDraft ? (written?.password ?? '') : previous,
      );
      setAccessSaved(true);
    } catch (caught) {
      setAccessError(caught?.message || String(caught));
    } finally {
      accessWriting.current = false;
      setAccessBusy(false);
    }
  };

  const accessEnabled = access?.enabled === true;
  const accessAddress = access?.addresses?.[0] ?? '';
  const saveAccessPassword = () => {
    const next = accessDraft.trim();
    if (!next || next === (access?.password ?? '')) return;
    void patchAccess({ password: next });
  };

  return (
    <div className="relative flex min-w-0 items-center">
      <Button
        ref={anchorRef}
        {...hover.hoverProps}
        variant="ghost"
        className={`composer-machine-trigger${remoteMachine ? ' is-remote' : ''}`}
        disabled={busy !== ''}
        title={`运行电脑：${title}${remoteMachine ? '（当前是另一台电脑）' : ''}`}
        aria-label={`运行电脑：${title}${remoteMachine ? '（当前是另一台电脑）' : ''}`}
        aria-expanded={open}
        onClick={(event) => {
          // 电脑名可拖选复制，松手不开关面板。
          if (clickCameFromTextSelection(event)) return;
          hover.pin();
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
          className="quick-pick-machine-dialog"
        >
          <div className="quick-pick-machine-search p-2">
            <Input
              ref={(instance) => {
                inputRef.current = instance?.dom ?? null;
              }}
              // 悬停预览展开时别把焦点从草稿里抢到搜索框：鼠标扫过按钮不该改变输入位置。
              autoFocus={!hover.byHover}
              value={query}
              aria-label="搜索运行电脑"
              placeholder="搜索会话服务里的电脑"
              spellCheck={false}
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !busy) closePicker();
              }}
            />
          </div>
          <div
            ref={machineListRef}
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
                    onClick={(event) => {
                      if (clickCameFromTextSelection(event)) return;
                      void select(machine);
                    }}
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
          {canControlAccess && (
            <div
              className="quick-pick-machine-access border-t border-line"
              title="允许同一局域网里的设备输入口令后打开这台电脑的完整界面"
            >
              <div className="flex items-center gap-2 px-3 py-2">
                <Wifi size={12} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1 text-[11px] text-fg-soft">本机局域网访问</span>
                {accessSaved && <span className="shrink-0 text-[10px] text-success">已保存</span>}
                <span className="mica-config-ui is-embed quick-pick-access-switch">
                  <ConfigSwitch
                    checked={accessEnabled}
                    label="本机局域网访问"
                    disabled={!access || accessBusy}
                    onChange={(next) => void patchAccess({ enabled: next })}
                  />
                </span>
              </div>
              {accessEnabled && (
                <div className="px-3 pb-2">
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={accessDraft}
                      spellCheck={false}
                      maxLength={64}
                      aria-label="访问口令"
                      placeholder="访问口令"
                      className="text-input min-w-0 flex-1"
                      onChange={setAccessDraft}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          saveAccessPassword();
                        }
                      }}
                      onBlur={saveAccessPassword}
                    />
                    <span className="shrink-0 text-[10px] text-fg-dim">回车保存</span>
                  </div>
                  {accessAddress ? (
                    <p className="mt-1.5 text-[10px] leading-4 text-fg-dim">
                      别人打开 <span className="text-fg-muted">{accessAddress}</span> 时输入上面的口令
                    </p>
                  ) : (
                    <p className="mt-1.5 text-[10px] leading-4 text-fg-dim">
                      运行时监听地址就绪后，这里会显示别人要打开的地址。
                    </p>
                  )}
                  {accessAddress && access?.password === '0000' && (
                    <p className="text-[10px] leading-4 text-warn-soft">
                      默认口令 0000，建议改掉
                    </p>
                  )}
                </div>
              )}
              {accessError && (
                <div className="px-3 pb-2 text-[10px] leading-4 text-danger">{accessError}</div>
              )}
            </div>
          )}
        </QuickPickDialog>
      )}
    </div>
  );
}
