import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 写进插件自己的 `data.json` 的那一段状态行。
 *
 * 文件位置与 host 的 `ctx.data` 相同（都是 `plugin-data/<id>/data.json`）：配置页只从那里
 * 读清单声明的 `status`，所以状态既走这里直接落盘，不走 `ctx.data`。名字刻意不叫
 * `PluginData`——那已经是 host 那份通用插件数据的类型，这里只是它的一个字段。
 *
 * 写这个文件的只有持有同步服务的那个宿主进程（连接数变化与生命周期事件都在它里面），
 * 所以下面是单写者的「读整份 → 合并一个字段 → 临时文件改名」；多写者就要换成 host 那套
 * 带锁与 `expectedVersion` 的写入。
 */
export type PluginStatus = { target?: { text: string; tone?: 'ok' | 'error' } };

export function readPluginStatus(dir: string): PluginStatus {
  try {
    const data = JSON.parse(readFileSync(join(dir, 'data.json'), 'utf8')) as PluginStatus;
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function updatePluginStatus(dir: string, patch: PluginStatus): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'data.json');
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...readPluginStatus(dir), ...patch })}\n`, { mode: 0o600 });
  renameSync(temp, file);
}
