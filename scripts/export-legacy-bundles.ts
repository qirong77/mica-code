#!/usr/bin/env bun
/**
 * 方案 A 第一步（在本机跑）：把旧会话编成「服务器能直接吃」的包。
 *
 * 输出目录结构：
 *   sessions/<id>.json     一次会话的 wire 载荷（messages/parts/usage/metadata/plugins）
 *   objects/<sha256>       大于 64 KB 的内容块与图片，按内容寻址
 *   manifest.json          条数与清单，服务器端导入器据此遍历
 *
 * 之所以在这里编：本机 CPU 便宜、网贵。编完的包压一次 gzip 传上去，服务器内部
 * 走回环导入，省掉上万次公网往返。
 *
 * 用法：bun scripts/export-legacy-bundles.ts --out /tmp/mica-bundles [--from ~/.mica/sessions]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeCloudSession } from '@packages/mica-session/cloud-codec.js';
import { loadLegacySessions } from './lib/legacy-sessions.js';

const argv = process.argv.slice(2);
const value = (name: string, fallback: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
};

const from = resolve(value('from', join(homedir(), '.mica', 'sessions')));
const out = resolve(value('out', '/tmp/mica-bundles'));
const sessionsDir = join(out, 'sessions');
const objectsDir = join(out, 'objects');
mkdirSync(sessionsDir, { recursive: true });
mkdirSync(objectsDir, { recursive: true });

const { sessions, stats } = loadLegacySessions(from);
console.log(JSON.stringify({ from, out, ...stats }, null, 1));

const written = new Set<string>();
let objects = 0;
let objectBytes = 0;
let bytes = 0;
const started = Date.now();

for (const [index, session] of sessions.entries()) {
  const put = async (data: Uint8Array): Promise<string> => {
    const hash = createHash('sha256').update(data).digest('hex');
    if (!written.has(hash)) {
      writeFileSync(join(objectsDir, hash), data);
      written.add(hash);
      objects++;
      objectBytes += data.length;
    }
    return hash;
  };
  const bundle = await encodeCloudSession(session, put);
  const payload = {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    metadata: { ...bundle.metadata, legacyImported: true, legacyUpdatedAt: session.updatedAt },
    messages: bundle.messages,
    usage: bundle.usage,
    plugins: bundle.plugins,
  };
  const text = JSON.stringify(payload);
  bytes += Buffer.byteLength(text);
  writeFileSync(join(sessionsDir, `${session.id}.json`), text);
  if ((index + 1) % 250 === 0) console.log(`  … ${index + 1}/${sessions.length}（对象 ${objects}，${(bytes / 1048576).toFixed(0)} MB）`);
}

writeFileSync(join(out, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), sessions: sessions.length, objects }, null, 1));
console.log(
  JSON.stringify(
    {
      会话: sessions.length,
      载荷MB: Math.round(bytes / 1048576),
      对象: objects,
      对象MB: Math.round(objectBytes / 1048576),
      耗时秒: Math.round((Date.now() - started) / 1000),
    },
    null,
    1,
  ),
);
