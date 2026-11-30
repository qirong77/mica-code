#!/usr/bin/env node
/**
 * 反向校验：从服务端把密文拉回来、解密、与本地文件逐字节比对。
 *
 * 上传脚本说「成功」只代表服务端收下了；能解开并且和本地一致，才算真的同步。
 * 它是排查「是不是传了但坏了」的唯一手段，也是加密/压缩/分片三段逻辑的回归。
 *
 *   node mica-verify.mjs --server https://qirong77.com/mica-sync-api --limit 20
 */
import { createDecipheriv, createHash, createHmac, scryptSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const HOME = process.env.MICA_HOME || join(homedir(), '.mica');
const STATE_FILE = process.env.MICA_SYNC_STATE || join(homedir(), '.mica-sync-state.json');
const SPACE = process.env.MICA_SYNC_SPACE || 'default';
const TOKEN = process.env.MICA_SYNC_TOKEN || '';
const SERVER = (process.env.MICA_SYNC_SERVER || '').replace(/\/+$/, '');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

if (!SERVER || !TOKEN) {
  console.error('需要 MICA_SYNC_SERVER 与 MICA_SYNC_TOKEN');
  process.exit(1);
}

const LIMIT = Number(arg('limit', '20'));
const RETRIES = Math.max(1, Number(arg('retries', '5')) || 5);
const KEYS_FILE = arg('keys-file', '');

const encryptionKey = scryptSync(TOKEN, `mica-sync-v1:${SPACE}`, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const authToken = createHmac('sha256', encryptionKey).update('mica-sync-auth-v1').digest('hex');

function open(sealed, key) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(Buffer.from(key, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]);
}

async function get(key) {
  let lastError;
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      const response = await fetch(`${SERVER}/v1/documents?key=${encodeURIComponent(key)}`, {
        headers: { 'x-mica-sync-token': authToken },
        signal: AbortSignal.timeout(120_000),
      });
      const payload = await response.json().catch(() => ({}));
      // 502/503/504/429 通常是反代、隧道或临时限流，不应直接判定为数据缺失。
      const incomplete = response.status === 200 && !payload.document;
      if ((!incomplete && ![502, 503, 504, 429].includes(response.status)) || attempt + 1 >= RETRIES) {
        return { status: response.status, document: payload.document };
      }
      await sleep(800 * 2 ** attempt);
    } catch (error) {
      lastError = error;
      if (attempt + 1 < RETRIES) await sleep(800 * 2 ** attempt);
    }
  }
  throw lastError ?? new Error('verification request failed');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CHUNK_BYTES = 256 * 1024;

/**
 * 分片读回一份大文档。
 *
 * 单次 GET 一个 3–5MB 的会话，响应体会在隧道里被截断；这里按 offset 一路取到
 * total，拼出来的密文与上传时完全一致，再走同样的解密与比对。
 */
async function getChunked(key) {
  const buffers = [];
  let meta = null;
  let offset = 0;
  for (;;) {
    const query = `key=${encodeURIComponent(key)}&offset=${offset}&length=${CHUNK_BYTES}`;
    let payload;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      try {
        const response = await fetch(`${SERVER}/v1/documents/chunk?${query}`, {
          headers: { 'x-mica-sync-token': authToken },
          signal: AbortSignal.timeout(120_000),
        });
        const body = await response.json().catch(() => ({}));
        if (response.status === 404) return { status: 404, document: null };
        if (response.status === 200 && typeof body.data === 'string') {
          payload = body;
          break;
        }
        await sleep(800 * 2 ** attempt);
      } catch {
        await sleep(800 * 2 ** attempt);
      }
    }
    if (!payload) throw new Error('chunk read failed');
    meta = payload;
    if (payload.total === 0) {
      return { status: 200, document: { version: payload.version, hash: payload.hash, size: payload.size, deleted: true } };
    }
    const piece = Buffer.from(payload.data, 'base64');
    buffers.push(piece);
    offset += piece.length;
    if (piece.length === 0 || offset >= payload.total) break;
  }
  return {
    status: 200,
    document: {
      version: meta.version,
      hash: meta.hash,
      size: meta.size,
      sealed: {
        algorithm: meta.algorithm,
        iv: meta.iv,
        tag: meta.tag,
        ciphertext: Buffer.concat(buffers).toString('base64'),
      },
    },
  };
}

const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { documents: {} };
const keys = KEYS_FILE
  ? readFileSync(KEYS_FILE, 'utf8').split(/\r?\n/).map((key) => key.trim()).filter(Boolean)
  : Object.keys(state.documents).slice(0, LIMIT);
if (keys.length === 0) {
  console.log('本地状态里没有已上传记录，没什么可校验的');
  process.exit(0);
}

let ok = 0;
let bad = 0;
let missing = 0;

// 每一项都是一次独立读取，串行校验会把几千个对象拖成半小时；4 路并发只影响
// 校验速度，不改变判定口径。
const verifyKey = async (key) => {
  try {
    const known = state.documents[key];
    // 超过 1MB 的文档单次 GET 会在隧道里被截断，直接走分片；小文档读残缺时也回退一次。
    let remote = known && known.size > 1_000_000 ? await getChunked(key) : await get(key);
    if (remote.status === 200 && !remote.document) remote = await getChunked(key);
    if (remote.status !== 200 || !remote.document) {
      missing += 1;
      console.log(`missing ${key} (status ${remote.status})`);
      return;
    }
    const record = remote.document;
    if (!record.sealed) {
      // 删除标记没有正文，能读到就说明同步关系正确。
      ok += 1;
      return;
    }
    const bytes = open(record.sealed, key);
    const plaintext = createHash('sha256').update(bytes).digest('hex') === record.hash ? bytes : gunzipSync(bytes, { maxOutputLength: record.size || 1 });
    const localPath = join(HOME, key);
    if (!existsSync(localPath)) {
      console.log(`skip ${key}（本地已没有这个文件）`);
      return;
    }
    const local = readFileSync(localPath);
    const localHash = createHash('sha256').update(local).digest('hex');
    const remoteHash = createHash('sha256').update(plaintext).digest('hex');
    if (localHash === remoteHash) {
      ok += 1;
    } else {
      bad += 1;
      console.log(`MISMATCH ${key} local=${localHash.slice(0, 12)} remote=${remoteHash.slice(0, 12)}`);
    }
  } catch (error) {
    bad += 1;
    console.log(`error ${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const queue = [...keys];
await Promise.all(
  Array.from({ length: Math.min(4, keys.length) }, async () => {
    while (queue.length > 0) {
      const key = queue.shift();
      await verifyKey(key);
    }
  }),
);

console.log(`\n校验 ${keys.length} 项：一致 ${ok} 不一致 ${bad} 缺失 ${missing}`);
if (bad > 0 || missing > 0) process.exitCode = 1;
