#!/usr/bin/env bun
/**
 * 用真实的插件启动器跑一次同步，验证云同步的端到端行为。
 *
 * 它构造的是一个「和桌面端一样」的 ctx（设置、插件数据目录、常驻调度器、健康上报），
 * 然后调用 `plugins/cloud-sync/launcher.js`——也就是说跑的是产品代码本身，不是测试替身。
 * 每个进程只用一个 MICA_HOME，所以两台「电脑」就是两个进程。
 *
 * 用法：
 *   MICA_HOME=/tmp/a MICA_VERIFY_SERVER=http://127.0.0.1:8799 bun run scripts/verify-cloud-sync.ts sync < /path/to/test-password
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import createLauncher from '../plugins/cloud-sync/launcher.js';

const action = process.argv[2] ?? 'sync';

const home = process.env.MICA_HOME;
if (!home) throw new Error('必须设置 MICA_HOME');

const dataDirectory = join(home, 'plugin-data', 'cloud-sync');
mkdirSync(dataDirectory, { recursive: true });

const settings = { serverUrl: process.env.MICA_VERIFY_SERVER ?? '', password: readFileSync(0, 'utf8').trim() };

const launcher = createLauncher({
  dataDirectory,
  settings: { get: () => settings, set: () => {} },
  // 不排期：验证脚本自己决定什么时候跑，避免「后台也在跑」让结果不可复现。
  background: { register: () => ({ dispose() {} }) },
  health: { report() {}, read: () => null, clear() {} },
  control: async () => ({}),
});

try {
  const result =
    action === 'sync'
      ? await launcher.request('syncNow', {})
      : action === 'status'
        ? await launcher.request('status', {})
        : action === 'test'
          ? await launcher.request('testConnection', {})
          : await launcher.request(action, {});
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`同步失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await launcher.dispose();
}
