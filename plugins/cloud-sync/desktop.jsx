import { useEffect, useRef, useState } from 'react';
import { Monitor, Plus } from 'lucide-react';
import { remoteCatalogError, remoteDeviceRows } from './remote-workspace.js';

function errorText(problem) {
  if (!problem) return '';
  if (typeof problem === 'string') return problem;
  return String(problem.message ?? problem);
}

/* ------------------------------------------------------------------ 输入框入口 */

/** 设备弹层：草稿可以选择执行机和那台机器的项目目录；真实 session 绑定后入口只读。 */
function workspaceName(cwd) {
  return String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || cwd;
}

export function ConnectedDeviceList({ catalog, loading, error, target, onPick, onAdd }) {
  const devices = remoteDeviceRows(catalog).filter((device) => device.online);
  return (
    <>
      {error ? <div className="quick-pick-notice" role="alert">{error}</div> : null}
      <div className="quick-pick-list" aria-busy={loading}>
        <button type="button" className={`quick-pick-option mica-picker-row ${!target ? 'is-selected' : ''}`}
          title="在当前电脑上运行" onClick={() => onPick(null)}>
          <Monitor size={15} /><span className="mica-picker-label">本机</span>
        </button>
        {!devices.length && !error ? (
          <p className="quick-pick-empty" role="status">{loading ? '正在读取设备…' : '暂无已连接设备'}</p>
        ) : null}
        {devices.map((device) => device.workspaces.length ? device.workspaces.map((cwd) => {
          const selected = target?.deviceId === device.deviceId && target.cwd === cwd;
          return (
            <button key={`${device.deviceId}:${cwd}`} type="button"
              className={`quick-pick-option mica-picker-row ${selected ? 'is-selected' : ''}`}
              title={`${device.name} · ${cwd}`} onClick={() => onPick(device, cwd)}>
              <Monitor size={15} /><span className="mica-picker-label">{device.name} · {workspaceName(cwd)}</span>
            </button>
          );
        }) : (
          <p key={device.deviceId} className="quick-pick-empty">{device.name}：暂无可用项目目录</p>
        ))}
      </div>
      <footer className="quick-pick-foot">
        <button type="button" className="quick-pick-option mica-picker-row" onClick={onAdd}>
          <Plus size={15} /><span className="mica-picker-label">添加设备</span>
        </button>
      </footer>
    </>
  );
}

export function Composer({ api, isMobile, onOpenSettings, QuickPickDialog, session, onExecutionTargetChange }) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const target = session?.executionTarget || null;
  const locked = Boolean(session?.sessionId);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    let current = true;
    const load = async () => {
      try {
        const data = await api.launcher.request('remoteDevices');
        if (current) {
          setCatalog(data);
          setError(remoteCatalogError(data));
        }
      } catch (problem) {
        if (current) {
          setCatalog(null);
          setError(errorText(problem));
        }
      } finally {
        if (current) setLoading(false);
      }
    };
    void load();
    return () => { current = false; };
  }, [open, api]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <>
      <button ref={triggerRef} type="button" className="arco-btn chat-context-action cloud-sync-device-trigger"
        aria-haspopup="dialog" aria-label={`执行设备：${target?.machineName || '本机'}`} aria-expanded={open}
        title={locked ? '已有会话固定在创建机器，不能切换设备' : `选择执行设备（当前：${target?.machineName || '本机'}）`}
        disabled={locked}
        onClick={() => { setError(''); setLoading(true); setOpen(!open); }}>
        <Monitor size={15} />{isMobile ? null : <span>{target?.machineName || '本机'}</span>}
      </button>
      {open && !locked && (
        <QuickPickDialog title="已连接设备" icon={<Monitor size={15} />} anchorRef={triggerRef}
          portal ref={panelRef} tabIndex={-1} onBackdrop={close}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
            if (!['Tab', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
            const index = buttons.indexOf(document.activeElement);
            const back = event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey);
            event.preventDefault();
            buttons[back && index < 0 ? buttons.length - 1 : (index + (back ? -1 : 1) + buttons.length) % buttons.length]?.focus();
          }}>
          <ConnectedDeviceList catalog={catalog} loading={loading} error={error} target={target}
            onPick={(device, cwd) => {
              if (!device) {
                onExecutionTargetChange?.(null);
                close();
                return;
              }
              onExecutionTargetChange?.({ deviceId: device.deviceId, machineName: device.name, cwd });
              close();
            }}
            onAdd={() => { close(); onOpenSettings(); }} />
        </QuickPickDialog>
      )}
    </>
  );
}
