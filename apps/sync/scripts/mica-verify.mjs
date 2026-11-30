#!/usr/bin/env node
/** Read v2 file chunks over HTTPS and compare verified bytes with local files.
 * Set MICA_SYNC_SERVER and optionally MICA_SYNC_SPACE, MICA_HOME,
 * MICA_SYNC_STATE or --keys-file. Legacy MICA_SYNC_TOKEN is also accepted.
 *   node apps/sync/scripts/mica-verify.mjs --limit 20 < /private/password-file
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, createHmac, scryptSync } from 'node:crypto';

const CHUNK = 256 * 1024;
async function remoteHeader(base, token, key, attempts) {
  let offset = 0,
    head;
  const digest = createHash('sha256');
  do {
    const url = `${base}/v2/documents/chunk?${new URLSearchParams({ key, offset: String(offset), length: String(CHUNK) })}`;
    let chunk;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, {
          headers: { 'x-mica-sync-token': token },
          redirect: 'error',
          signal: AbortSignal.timeout(120_000),
        });
        const data = await response.json();
        if (response.status === 404 && !offset && data?.code === 'document_not_found') return null;
        if (!response.ok) throw new Error('Request failed');
        chunk = data;
        break;
      } catch (error) {
        if (attempt === attempts) throw error;
        await delay(800);
      }
    }
    if (
      chunk?.key !== key ||
      chunk.offset !== offset ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size < 0 ||
      !Number.isSafeInteger(chunk.version) ||
      chunk.version < 1 ||
      typeof chunk.data !== 'string' ||
      (head && (head.version !== chunk.version || head.hash !== chunk.hash || head.size !== chunk.size))
    )
      throw new Error('Inconsistent chunk');
    head ??= { version: chunk.version, hash: chunk.hash, size: chunk.size, deleted: chunk.deleted };
    if (head.deleted === true) {
      if (offset || head.size !== 0 || head.hash !== '' || chunk.data !== '') throw new Error('Invalid tombstone');
      return head;
    }
    const bytes = Buffer.from(chunk.data, 'base64');
    if (bytes.length !== Math.min(CHUNK, head.size - offset) || bytes.toString('base64') !== chunk.data)
      throw new Error('Truncated chunk');
    digest.update(bytes);
    offset += bytes.length;
  } while (offset < head.size);
  if (digest.digest('hex') !== head.hash) throw new Error('Invalid remote digest');
  return head;
}

async function main() {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '20' },
      retries: { type: 'string', default: '5' },
      'keys-file': { type: 'string' },
      server: { type: 'string' },
    },
  });
  const limit = Number(values.limit),
    retries = Number(values.retries);
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(retries) || retries < 1)
    throw new Error('Invalid limit or retry count');
  const home = realpathSync(process.env.MICA_HOME || join(homedir(), '.mica'));
  const serverUrl = values.server || process.env.MICA_SYNC_SERVER;
  const password =
    process.env.MICA_SYNC_TOKEN || (!process.stdin.isTTY && readFileSync(0, 'utf8').replace(/\r?\n$/, ''));
  if (!serverUrl || !password || /[\r\n]/.test(password))
    throw new Error('Missing or invalid sync connection settings');
  // Keep the standalone verifier usable on hosts without the repository or Bun.
  const space = process.env.MICA_SYNC_SPACE?.trim() || 'default';
  const material = scryptSync(password.trim(), `mica-sync-v1:${space}`, 32, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  const token = createHmac('sha256', material).update('mica-sync-auth-v1').digest('hex');
  const url = new URL(serverUrl);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('Invalid server');
  const base = url.href.replace(/\/+$/, '');
  const keys = values['keys-file']
    ? readFileSync(values['keys-file'], 'utf8')
        .split(/\r?\n/)
        .map((k) => k.trim())
        .filter(Boolean)
    : Object.keys(
        JSON.parse(readFileSync(process.env.MICA_SYNC_STATE || join(homedir(), '.mica-sync-state.json'), 'utf8'))
          .documents,
      ).slice(0, limit);
  let ok = 0,
    missing = 0,
    bad = 0;
  for (const key of keys) {
    try {
      if (!key.split('/').every((s) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s))) throw new Error('Invalid key');
      const path = resolve(home, key);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || realpathSync(dirname(path)) !== dirname(path)))
        throw new Error('Invalid local path');
      const record = await remoteHeader(base, token, key, retries);
      if (!record || (!stat && !record.deleted)) {
        missing++;
        continue;
      }
      if (record.deleted ? !stat : createHash('sha256').update(readFileSync(path)).digest('hex') === record.hash) ok++;
      else bad++;
    } catch {
      bad++;
    }
  }
  console.log(`校验 ${keys.length} 项，一致 ${ok}，不一致或读取失败 ${bad}，缺失 ${missing}`);
  if (bad || missing) process.exitCode = 1;
}
main().catch(() => {
  console.error('校验失败，请检查参数、状态文件和连接配置。');
  process.exitCode = 1;
});
