import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { OperationOutcome } from '@packages/mica-diagnostics/operation.js';
import { prepareExtensionInstall, type InstallPrep } from './install.js';
import { startCookieService } from './service.js';
import { updatePluginStatus } from './status.js';
import {
  extensionAssets,
  extensionFiles,
  extensionFingerprint,
  extensionVersion,
} from './extensionSources.js';

export const COOKIE_SYNC_PORT = 19387;

/** 插件详情里的状态行。等待态顺带说清「还没装扩展」这个最常见的原因。 */
const STATUS_WAITING = '等待 Chrome（首次需在 Chrome 里加载扩展）';
const STATUS_CONNECTED = 'Chrome 已连接';

export type ExtensionInfo = { dir: string; version: string; fingerprint: string; updatedAt: number };

/** 磁盘上的扩展与「上次写入」记录。指纹用来判断是否需要重写，避免每次启动都刷 mtime。 */
type ExtensionMeta = { version: string; fingerprint: string; updatedAt: number };

function readMeta(file: string): ExtensionMeta | null {
  try {
    const meta = JSON.parse(readFileSync(file, 'utf8')) as ExtensionMeta;
    if (typeof meta?.fingerprint === 'string' && typeof meta.updatedAt === 'number') return meta;
  } catch {
    // 没有记录，或记录坏了：当作首次安装。
  }
  return null;
}

/**
 * 把内嵌进二进制的扩展同步到磁盘。每次插件加载都跑一次：Mica 升级后内嵌资源变新，
 * 磁盘上的副本跟着换掉，用户不需要在 chrome://extensions 里删了重装。
 *
 * 只有内容真的变了（或文件被删/被改）才重写，`updatedAt` 也只在那一刻推进——
 * 它表示「这份扩展最近一次被更新是什么时候」，不能每次启动都变成当前时间。
 */
function syncExtension(dataDir: string): ExtensionInfo {
  const target = join(dataDir, 'extension');
  const metaFile = join(dataDir, 'extension-meta.json');
  const meta = readMeta(metaFile);
  const expected: Array<[string, Buffer]> = Object.entries(extensionFiles).map(([name, content]) => [
    name,
    Buffer.from(content),
  ]);
  for (const [name, base64] of Object.entries(extensionAssets)) expected.push([name, Buffer.from(base64, 'base64')]);
  const outdated =
    meta?.fingerprint !== extensionFingerprint ||
    expected.some(([name, bytes]) => {
      try {
        return !readFileSync(join(target, name)).equals(bytes);
      } catch {
        return true;
      }
    });

  let updatedAt = meta?.updatedAt ?? 0;
  if (!meta || outdated) {
    mkdirSync(join(target, 'icons'), { recursive: true });
    for (const [name, bytes] of expected) writeFileSync(join(target, name), bytes, { mode: 0o600 });
    updatedAt = Date.now();
    writeFileSync(
      metaFile,
      `${JSON.stringify({ version: extensionVersion, fingerprint: extensionFingerprint, updatedAt }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  return { dir: target, version: extensionVersion, fingerprint: extensionFingerprint, updatedAt };
}

/**
 * 「安装 Chrome 扩展」动作的结果。
 *
 * 配置页把结果摊成一行，所以这里写成一整段：先说清目录在哪、已经替他做了什么，再把
 * Chrome 那边剩下的三步按顺序说完。装好之后扩展不需要任何配置——口令那一层已经没有了。
 */
export function installMessage(extension: ExtensionInfo, prep: InstallPrep): string {
  const prepared = [
    prep.copied ? '路径已复制到剪贴板' : '',
    prep.revealed ? '已在 Finder 里定位这个目录' : '',
    prep.opened ? '已替你打开扩展页' : '',
  ]
    .filter(Boolean)
    .join('、');
  return [
    `Chrome 扩展 v${extension.version} 的目录：${extension.dir}${prepared ? `（${prepared}）` : ''}。`,
    '1) 打开 chrome://extensions，右上角开「开发者模式」；',
    '2) 点「加载已解压的扩展程序」，在文件框按 ⌘⇧G 粘贴这个目录路径、选中它；',
    '3) 装好即连，不用填口令、不用改任何设置，点扩展图标就能看到状态。',
    'Chrome 里如果还挂着这条扩展的旧条目，先移除再加载这个目录。',
    `同步服务只在本机 127.0.0.1:${COOKIE_SYNC_PORT} 监听，Mica 退出就停止同步。`,
  ].join('');
}

export type CookieSyncSetupOptions = {
  /** 扩展、上次写入记录与状态行都在这个插件的 data 目录里。 */
  dataDir: string;
};

/**
 * Cookie 同步（Chrome 扩展）：随 Browser Control 插件一起装配。
 *
 * 服务只在本机 127.0.0.1:19387 监听，多个会话宿主同时装配时只有一个能绑上端口，
 * 其余进程按 `owned_elsewhere` 跳过并继续每 15 秒检查一次接管机会。
 */
export function setupCookieSync(ctx: PluginContext, { dataDir }: CookieSyncSetupOptions): void {
  // 插件每次加载都同步一次：Mica 升级后内嵌的扩展资源变新，磁盘上的副本自动跟上，
  // 扩展自己会比对 /health 里的指纹并重载，用户不需要重新「加载已解压的扩展程序」。
  let extension = syncExtension(dataDir);
  ctx.actions?.register('install', async () => {
    extension = syncExtension(dataDir);
    return { message: installMessage(extension, prepareExtensionInstall(extension.dir)) };
  });

  if (!process.env.MICA_BROWSER_URL || !ctx.desktop) return;
  let service: Awaited<ReturnType<typeof startCookieService>> | null = null;
  let disposed = false;
  let starting = false;
  const degradedDirections = new Map<string, string>();
  const observedDirections = new Set<string>();
  const start = async (): Promise<OperationOutcome> => {
    if (disposed) return { outcome: 'skipped', code: 'disposed' };
    if (starting) return { outcome: 'waiting', code: 'starting' };
    if (service) return { outcome: 'skipped', code: 'listener_running' };
    starting = true;
    try {
      const started = await startCookieService({
        port: COOKIE_SYNC_PORT,
        micaBrowserUrl: process.env.MICA_BROWSER_URL!,
        extensionInfo: () => extension,
        // 浏览器拒收某条 cookie 时把名字与原因记下来：不同步值，但足够判断是哪类属性写不进去。
        onWriteRejected: (entries) => ctx.logger.warn('cookie-sync:write-rejected', { entries }),
        onInvalidCookie: (entry) => ctx.logger.warn('cookie-sync:rejected-event', entry),
        onClientCount: (count) =>
          updatePluginStatus(dataDir, { target: { text: count > 0 ? STATUS_CONNECTED : STATUS_WAITING } }),
        onObservation: (event) => {
          const issueKey = `sync:${event.direction}`;
          if (event.outcome === 'error') {
            ctx.logger.warn('cookie-sync:operation', event);
            if (degradedDirections.get(event.direction) !== event.code)
              ctx.health.report({ issueKey, level: 'warn', message: `登录态同步 ${event.direction} 异常（${event.code}），正在自动恢复` });
            degradedDirections.set(event.direction, event.code);
          } else if (event.outcome === 'recovered' || (!observedDirections.has(event.direction) && !['incremental', 'to-browser'].includes(event.direction))) {
            ctx.logger.info('cookie-sync:recovered', event);
            if (degradedDirections.has(event.direction) || ctx.health.read?.(issueKey)?.level === 'warn')
              ctx.health.report({ issueKey, level: 'ok', message: `登录态同步 ${event.direction} 已恢复` });
            degradedDirections.delete(event.direction);
          }
          if (event.direction === 'reconcile' && event.outcome !== 'error' && event.repairPending === 0) {
            for (const direction of ['incremental', 'to-browser']) {
              if (degradedDirections.has(direction) || ctx.health.read?.(`sync:${direction}`)?.level === 'warn') {
                ctx.health.report({ issueKey: `sync:${direction}`, level: 'ok', message: '登录态同步补偿已由 Chrome 确认完成' });
                degradedDirections.delete(direction);
              }
            }
          }
          observedDirections.add(event.direction);
        },
      });
      if (disposed) {
        await started.close();
        return { outcome: 'cancelled', code: 'disposed' };
      }
      service = started;
      updatePluginStatus(dataDir, { target: { text: STATUS_WAITING } });
      ctx.health.clear('service:listener');
      return { outcome: 'waiting', code: 'listener_ready' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        updatePluginStatus(dataDir, { target: { text: '服务启动失败', tone: 'error' } });
        ctx.health.report({
          issueKey: 'service:listener',
          level: 'error',
          message: `同步服务启动失败：${error instanceof Error ? error.message : String(error)}`,
        });
        return { outcome: 'error', code: 'listener_failed' };
      }
      return { outcome: 'skipped', code: 'owned_elsewhere' };
    } finally {
      starting = false;
    }
  };
  void (ctx.operations ? ctx.operations.run('service.start', start) : start());
  ctx.background?.register({ id: 'service-owner', every: 15_000, run: start });
  ctx.onDispose(async () => {
    disposed = true;
    await service?.close();
    if (service) updatePluginStatus(dataDir, { target: { text: '服务已停止' } });
  });
}
