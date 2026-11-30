#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readStoreConfig } from './store-client.js';
import { createSyncServer, parseSyncService } from './server.js';

/**
 * 同步服务的启动入口。
 *
 * 默认只听回环：它本来就该放在反向代理或隧道后面（口令走的是请求头，明文 HTTP
 * 一旦暴露在公网就等于把令牌借给别人）。要对外提供时由 nginx / frp 负责 TLS。
 */
const storeConfig = readStoreConfig(process.env);
const service = parseSyncService(process.env.MICA_SYNC_SERVICE);
const port = Number(process.env.MICA_SYNC_PORT ?? (service === 'workspace' ? 8789 : 8788));
const host = process.env.MICA_SYNC_HOST ?? '127.0.0.1';
if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
  throw new Error('MICA_SYNC_HOST must be loopback. Configure an HTTPS reverse proxy for external access.');
}
const dataDirectory = resolve(process.env.MICA_SYNC_DATA ?? join(homedir(), '.mica-sync'));

if (service !== 'workspace') mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });

const { server } = createSyncServer({
  dataDirectory,
  storeConfig,
  authFile: process.env.MICA_SYNC_AUTH_FILE,
  service,
  logger: (line) => console.error(`[mica-cloud-server] ${line}`),
});

server.listen(port, host, () => {
  const address = server.address();
  console.log(
    `mica-cloud-server (${service}) listening on http://${host}:${typeof address === 'object' && address ? address.port : port}`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    // 长连接（等待中的同步请求）不应该让退出挂住。
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
