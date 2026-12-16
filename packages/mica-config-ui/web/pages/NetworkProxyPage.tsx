import { useEffect, useRef, useState } from 'react';
import { Input, Select } from '../components/ArcoSettings.js';
import { confirmDialog } from '../components/DialogHost.js';
import { Alert, SaveStatus, SettingRow, SettingsGroup } from '../components/Ui.js';
import { PageFrame } from '../components/PageFrame.js';
import { readNetworkProxy, writeNetworkProxy } from '../api.js';
import { useAutoSave } from '../useAutoSave.js';
import type { ConfigWebNetworkProxy } from '../../src/shared/types.js';

const NETWORK_PROXY_MODE_OPTIONS = [
  { value: 'off', label: '关闭（直连）' },
  { value: 'system', label: '自动（跟随系统代理）' },
  { value: 'manual', label: '手动' },
];

type NetworkProxyPageProps = {
  /** 宿主自己的重载入口；默认重载当前页面（桌面设置页与独立配置页都在这个页面上下文里）。 */
  onReload?(): void | Promise<void>;
};

/**
 * Network：本机网络代理设置。
 *
 * 存在 `$MICA_HOME/settings.sqlite3` 的 `network-proxy` 行，不随账号同步，也不进配置文档。
 * 选完自动保存，下一个请求就按新设置走——运行时靠 settings.sqlite3 的修改时间刷新；
 * 已经建立的连接不会自己换出口，所以保存成功后询问一次是否重新加载页面。
 * `off` 与没有这个设置时完全一样：不设任何代理，全部直连。
 */
export function NetworkProxyPage({ onReload = reloadCurrentPage }: NetworkProxyPageProps = {}) {
  const [settings, setSettings] = useState<ConfigWebNetworkProxy>({ mode: 'off' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const savedSettings = useRef<ConfigWebNetworkProxy | null>(null);
  const reloadPromptShown = useRef(false);
  const reloadPromptOpen = useRef(false);

  const save = useAutoSave<ConfigWebNetworkProxy, ConfigWebNetworkProxy>({
    save: writeNetworkProxy,
    onSaved: (saved) => {
      setSettings(saved);
      const previous = savedSettings.current;
      savedSettings.current = saved;
      // 手动地址是逐字自动保存的：一次编辑只问一次，没变的值也不必打扰。
      if (sameNetworkProxySettings(previous, saved) || reloadPromptShown.current) return;
      reloadPromptShown.current = true;
      void askForReload().catch((reloadError) => {
        reloadPromptShown.current = false;
        setError(formatError(reloadError));
      });
    },
  });

  /**
   * `manual` 还没填地址时先不保存（空地址会被校验拒绝），其余情况交给防抖自动保存。
   */
  function apply(next: ConfigWebNetworkProxy) {
    setSettings(next);
    if (next.mode === 'manual' && !(next.url ?? '').trim()) return;
    save.schedule(next);
  }

  async function load() {
    await save.flush();
    setLoading(true);
    setError(null);
    save.clearError();
    try {
      const loaded = await readNetworkProxy();
      savedSettings.current = loaded;
      setSettings(loaded);
    } catch (loadError) {
      setError(formatError(loadError));
    } finally {
      setLoading(false);
    }
  }

  async function askForReload() {
    if (reloadPromptOpen.current) return;
    reloadPromptOpen.current = true;
    try {
      const confirmed = await confirmDialog({
        title: '重新加载应用？',
        message: '网络代理已保存。重新加载可让当前页面与已有连接按新代理恢复；也可以稍后手动刷新。',
        confirmText: '重新加载',
        cancelText: '稍后',
      });
      if (confirmed) await onReload();
    } finally {
      reloadPromptOpen.current = false;
    }
  }

  useEffect(() => {
    void load();
    // 首次加载只看这一个入口。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <PageFrame
      title="网络代理"
      description="Mica 自己发出的网络请求走哪个出口；本机设置，不随账号同步"
      actions={
        <div className="toolbar">
          <SaveStatus saving={save.saving} saved={save.status === 'saved'} />
        </div>
      }
    >
      <div className="config-page">
        {error ? <Alert message={error} /> : null}
        {loading ? (
          <div className="page-loading">正在加载网络代理设置…</div>
        ) : (
          <div className="config-page-body">
            <SettingsGroup
              title="代理"
              description="只作用于 Mica 自己的网络请求（模型请求、会话服务、网页抓取），本地地址始终直连。"
            >
              {save.error ? <Alert message={save.error} /> : null}
              <SettingRow
                label="代理模式"
                htmlFor="network-proxy-mode"
                hint="关闭：直连，和没有这个设置时一样。自动：跟随系统代理设置（macOS 读「网络」里的 HTTP/HTTPS 代理）。手动：填一个 HTTP 代理地址。"
              >
                <Select
                  id="network-proxy-mode"
                  value={settings.mode}
                  options={NETWORK_PROXY_MODE_OPTIONS}
                  aria-label="网络代理模式"
                  onChange={(mode) => apply({ ...settings, mode: mode as ConfigWebNetworkProxy['mode'] })}
                />
              </SettingRow>
              {settings.mode === 'manual' ? (
                <SettingRow
                  label="代理地址"
                  htmlFor="network-proxy-url"
                  hint="只支持 HTTP 代理，例如 http://127.0.0.1:17890。"
                >
                  <Input
                    id="network-proxy-url"
                    value={settings.url ?? ''}
                    spellCheck={false}
                    placeholder="http://127.0.0.1:17890"
                    aria-label="代理地址"
                    onChange={(url) => apply({ mode: 'manual', url })}
                  />
                </SettingRow>
              ) : null}
            </SettingsGroup>
          </div>
        )}
      </div>
    </PageFrame>
  );
}

function sameNetworkProxySettings(
  left: ConfigWebNetworkProxy | null,
  right: ConfigWebNetworkProxy,
): boolean {
  return left?.mode === right.mode && (left?.url ?? '') === (right.url ?? '');
}

function reloadCurrentPage(): void {
  window.location.reload();
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
