import { useEffect, useRef, useState } from 'react';
import { Monitor, Plus } from 'lucide-react';
import { remoteCatalogError, remoteDeviceRows } from './remote-workspace.js';

function errorText(problem) {
  if (!problem) return '';
  if (typeof problem === 'string') return problem;
  return String(problem.message ?? problem);
}

/* ------------------------------------------------------------------ 输入框入口 */

/**
 * 设备弹层。选中的结果目前只打印到控制台：切设备继续留在当前对话里，由「这条对话
 * 在哪台机器上跑」决定，不再整页跳走。真正的远程执行还没接上。
 */
export function ConnectedDeviceList({ catalog, loading, error, onPick, onAdd }) {
  const devices = remoteDeviceRows(catalog).filter((device) => device.online);
  return (
    <>
      {error ? <div className="quick-pick-notice" role="alert">{error}</div> : null}
      <div className="quick-pick-list" aria-busy={loading}>
        {!devices.length && !error ? (
          <p className="quick-pick-empty" role="status">{loading ? '正在读取设备…' : '暂无已连接设备'}</p>
        ) : null}
        {devices.map((device) => (
          <button key={device.deviceId} type="button" className="quick-pick-option mica-picker-row"
            title={device.name} onClick={() => onPick(device.deviceId)}>
            <Monitor size={15} /><span className="mica-picker-label">{device.name}</span>
          </button>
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

export function Composer({ api, isMobile, onOpenSettings, QuickPickDialog }) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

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
        aria-haspopup="dialog" aria-label="设备" aria-expanded={open} title="选择设备"
        onClick={() => { setError(''); setLoading(true); setOpen(!open); }}>
        <Monitor size={15} />{isMobile ? null : <span>设备</span>}
      </button>
      {open && (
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
          <ConnectedDeviceList catalog={catalog} loading={loading} error={error}
            onPick={(deviceId) => {
              const name = remoteDeviceRows(catalog).find((device) => device.deviceId === deviceId)?.name ?? deviceId;
              console.log(`[mica-cloud] 选择设备：${name}（${deviceId}）—— 远程执行还没接入，先留在当前对话`);
              close();
            }}
            onAdd={() => { close(); onOpenSettings(); }} />
        </QuickPickDialog>
      )}
    </>
  );
}
