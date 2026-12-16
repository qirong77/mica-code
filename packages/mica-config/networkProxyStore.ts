import { statSync } from 'node:fs';
import {
  normalizeNetworkProxySettings,
  setNetworkProxySettings,
  setNetworkProxySettingsProvider,
  type NetworkProxySettings,
} from '@packages/mica-common/networkProxy.js';
import { localSettingsPath, readLocalSetting, writeLocalSetting } from './localSettings.js';

/**
 * 网络代理设置落本机（`$MICA_HOME/settings.sqlite3` 的 `network-proxy` 行）。
 *
 * 它是本机网络环境的属性，不随账号配置文档同步到云端，也不进任何会话快照。
 * 读取是同步的，可以在任何网络请求之前完成——所以启动时的第一份配置/会话请求就带上了代理。
 *
 * 设置页可能跑在另一个进程（config-web），所以 micaFetch 每次解析前都会来这里按
 * `settings.sqlite3`（含 -wal）的修改时间刷新一次：别的进程改了设置，下一个请求即生效。
 */
export const NETWORK_PROXY_SETTING_KEY = 'network-proxy';

let loaded = false;
let cached: { stamp: string | undefined; settings: NetworkProxySettings } | undefined;

/**
 * settings.sqlite3 是 WAL 模式：新写入先进 `-wal`，主文件 mtime 可能不变，
 * 所以把两个文件的 mtime 取最大值当作「有没有变」的戳。
 */
function settingsStamp(): string | undefined {
  const main = statSync(localSettingsPath(), { throwIfNoEntry: false });
  if (!main) return undefined;
  const wal = statSync(`${localSettingsPath()}-wal`, { throwIfNoEntry: false });
  return `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
}

function readFromDisk(): NetworkProxySettings {
  const stamp = settingsStamp();
  if (cached && cached.stamp === stamp) return cached.settings;
  let settings: NetworkProxySettings;
  try {
    const raw = readLocalSetting(NETWORK_PROXY_SETTING_KEY)?.value;
    settings = normalizeNetworkProxySettings(raw);
  } catch {
    settings = { mode: 'off' };
  }
  cached = { stamp, settings };
  return settings;
}

/** 从本机读代理设置并立即生效；读不到/读坏了都回落到「关闭」（直连）。 */
export function readNetworkProxySettings(): NetworkProxySettings {
  const settings = readFromDisk();
  setNetworkProxySettings(settings);
  loaded = true;
  return settings;
}

export function isNetworkProxyLoaded(): boolean {
  return loaded;
}

/** 校验、写回本机并立即生效。 */
export function writeNetworkProxySettings(input: unknown): NetworkProxySettings {
  const settings = normalizeNetworkProxySettings(input);
  writeLocalSetting(NETWORK_PROXY_SETTING_KEY, settings);
  setNetworkProxySettings(settings);
  loaded = true;
  cached = { stamp: settingsStamp(), settings };
  return settings;
}

// 每次 micaFetch 解析代理前调用：文件没变就只做两次 stat，变了才读 SQLite。
setNetworkProxySettingsProvider(readFromDisk);
