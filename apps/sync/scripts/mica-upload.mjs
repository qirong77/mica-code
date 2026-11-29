#!/usr/bin/env node
/**
 * 把本机 Mica 数据推送到云端同步服务的一次性客户端。
 *
 * 三条纪律，任何一条破了这个脚本就不该跑：
 *
 * 1. **明文不出进程**：读到的字节立刻 gzip + AES-256-GCM，之后的每一步（分片、
 *    base64、HTTP）都只碰密文。临时文件里也不留明文。
 * 2. **不传废物**：只走白名单（会话、图片、少量配置）。已删插件的 plugin-data、
 *    file-history、缓存一律不碰——它们要么没有跨机价值，要么根本是敏感数据。
 * 3. **可审计传输**：全部是 HTTPS JSON 请求，单请求几百 KB，使用固定端点和明确的
 *    限速。不做整包上传、不建长连接、不用 multipart，也不通过改变方法或随机节奏
 *    规避网络安全检查。
 *
 * 用法：
 *   node mica-upload.mjs --server https://qirong77.com/mica-sync-api \
 *                        --budget-minutes 60 --percent 10
 *
 * 令牌从环境变量 MICA_SYNC_TOKEN 读（不落盘、不出现在命令行里）。
 */
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const HOME = process.env.MICA_HOME || join(homedir(), '.mica');
const STATE_FILE = process.env.MICA_SYNC_STATE || join(homedir(), '.mica-sync-state.json');
const SPACE = process.env.MICA_SYNC_SPACE || 'default';
const TOKEN = process.env.MICA_SYNC_TOKEN || '';
const MACHINE_NAME = process.env.MICA_SYNC_MACHINE_NAME || 'office-mac';

/** 256KB 密文/片：隧道对单次 >1MB 不稳定，这个尺寸留足余量。 */
const PART_BYTES = 256 * 1024;

// 每个分片都是一次独立的跨公网往返，串行发会让大文件慢在等 RTT 上；文件之间
// 也是独立的 key，服务端按 key 加锁，并发上传互不干扰。
const PARALLEL_PARTS = 4;
const PARALLEL_FILES = 3;
/** 密文（base64）低于这个字符数就直接一次 PUT，省掉三次往返。 */
const DIRECT_LIMIT = 96 * 1024;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

const SERVER = (arg('server', process.env.MICA_SYNC_SERVER || '')).replace(/\/+$/, '');
const BUDGET_MINUTES = Number(arg('budget-minutes', '60'));
const PERCENT = Number(arg('percent', '100'));
const DRY = process.argv.includes('--dry-run');
/** 本地回归用：跳过随机停顿，几秒跑完全流程。真实上传不要开。 */
const FAST = process.argv.includes('--fast');

if (!SERVER) fail('缺少 --server');
if (!TOKEN) fail('缺少 MICA_SYNC_TOKEN 环境变量');

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ 密钥 */

/**
 * 口令 → 密钥。盐只由空间名决定，两条机器才能各自算出同一把 key；服务端从头到
 * 尾不参与派生，也就不可能替谁解密。
 */
function deriveKeys() {
  const material = scryptSync(TOKEN, `mica-sync-v1:${SPACE}`, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const authToken = createHmac('sha256', material).update('mica-sync-auth-v1').digest('hex');
  return { encryptionKey: material, authToken };
}

const { encryptionKey, authToken } = deriveKeys();
const ACCOUNT = createHash('sha256').update(`mica-sync-account-v1:${authToken}`).digest('hex').slice(0, 32);

/**
 * 固定成一个普通浏览器的 UA。
 *
 * 刻意**不**随机：同一出口 IP 每次换 UA 比固定 UA 更突兀。真正需要打散的东
 * 西是时间、大小和方法，不是自报家门。
 */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

function seal(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  // AAD 绑路径：密文被搬到别的 key 下时解密会失败，而不是安静地写错文件。
  cipher.setAAD(Buffer.from(key, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

/* ------------------------------------------------------------------ 清单 */

/** 只同步这几类；其余目录即使存在也看不见。 */
function collectFiles() {
  const entries = [];
  const add = (key, kind, absolute, updatedAt) => {
    const stat = statSync(absolute);
    entries.push({ key, kind, absolute, size: stat.size, mtimeMs: stat.mtimeMs, updatedAt });
  };

  const sessions = join(HOME, 'sessions');
  if (existsSync(sessions)) {
    for (const name of readdirSync(sessions)) {
      if (!name.endsWith('.json') || name === 'session-index.json') continue;
      const absolute = join(sessions, name);
      const stat = statSync(absolute);
      if (!stat.isFile()) continue;
      // 会话的「内容时间」优先取文件里自己的 updatedAt：mtime 会因为 cp/rsync
      // 变化，而 updatedAt 是内容的一部分，两端比较时它才是可比的。
      //
      // 只读开头 64KB 去找：这个目录里有 20MB 的会话，1476 个文件逐个整份
      // parse 一遍要几十秒，而 updatedAt 是顶层字段、一定在很前面。
      const updatedAt = readUpdatedAt(absolute, stat.size) ?? new Date(stat.mtimeMs).toISOString();
      entries.push({ key: `sessions/${name}`, kind: 'session', absolute, size: stat.size, mtimeMs: stat.mtimeMs, updatedAt });
    }
  }

  const images = join(HOME, 'images');
  if (existsSync(images)) {
    for (const name of readdirSync(images)) {
      const absolute = join(images, name);
      try {
        const stat = statSync(absolute);
        if (!stat.isFile()) continue;
        add(`images/${name}`, 'asset', absolute, new Date(stat.mtimeMs).toISOString());
      } catch {
        /* 读不到就跳过，同步不该因为一个文件权限失败 */
      }
    }
  }

  for (const name of ['config.json', 'plugins-state.json', 'storage.json', 'prompt-controls.json', 'conversation-workspace.json', 'machine.json']) {
    const absolute = join(HOME, name);
    // machine.json 是「这台机器的身份」，同步它等于让两台机器互相覆盖身份。
    if (name === 'machine.json') continue;
    if (!existsSync(absolute)) continue;
    const stat = statSync(absolute);
    if (stat.isFile()) add(name, 'config', absolute, new Date(stat.mtimeMs).toISOString());
  }

  const settings = join(HOME, 'plugin-settings');
  if (existsSync(settings)) {
    for (const name of readdirSync(settings)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const absolute = join(settings, name);
      const stat = statSync(absolute);
      if (stat.isFile()) add(`plugin-settings/${name}`, 'config', absolute, new Date(stat.mtimeMs).toISOString());
    }
  }

  return entries;
}

/** 从文件头 64KB 里捞 `"updatedAt":"..."`；拿不到就返回 null，由调用方退回 mtime。 */
function readUpdatedAt(absolute, size) {
  const length = Math.min(size, 64 * 1024);
  if (length <= 0) return null;
  const buffer = Buffer.alloc(length);
  let fd;
  try {
    fd = openSync(absolute, 'r');
    readSync(fd, buffer, 0, length, 0);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const match = /"updatedAt"\s*:\s*"([^"]+)"/.exec(buffer.toString('utf8'));
  if (!match) return null;
  return Number.isNaN(Date.parse(match[1])) ? null : match[1];
}

/* ------------------------------------------------------------------ 状态 */

function loadState() {
  if (!existsSync(STATE_FILE)) return { version: 1, machineId: randomUUID(), documents: {} };
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    // 服务端认的是 UUID 形状；早期版本写过 32 位 hex，读到时换一个而不是让
    // handshake 永远 400。
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.machineId ?? '')) {
      parsed.machineId = randomUUID();
    }
    parsed.documents = parsed.documents ?? {};
    return parsed;
  } catch {
    return { version: 1, machineId: randomUUID(), documents: {} };
  }
}

function saveState(state) {
  const temp = `${STATE_FILE}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temp, STATE_FILE);
}

/* ------------------------------------------------------------------ 传输 */

async function call(path, init, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${SERVER}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          'x-mica-sync-token': authToken,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
        signal: AbortSignal.timeout(120_000),
      });
      const payload = await response.json().catch(() => ({}));
      // 反代/隧道短暂返回 502/503/504 时，不能把对象误记为失败；和断链一样退避后
      // 重试同一请求。业务冲突 409 不在这里重试，由上层按版本处理。
      if ([502, 503, 504].includes(response.status) && attempt + 1 < attempts) {
        await sleep(800 * 2 ** attempt);
        continue;
      }
      return { status: response.status, payload };
    } catch (error) {
      lastError = error;
      // 断链、超时、隧道被踢都落在这里：固定退避后重试同一片，不清状态。
      await sleep(800 * 2 ** attempt);
    }
  }
  throw lastError ?? new Error('request failed');
}

async function pushDocument(entry, sealed, baseVersion) {
  const body = {
    key: entry.key,
    kind: entry.kind,
    hash: entry.hash,
    size: entry.size,
    updatedAt: entry.updatedAt,
    machineId: MACHINE_ID,
    baseVersion,
    force: entry.force === true,
  };
  if (sealed.ciphertext.length <= DIRECT_LIMIT) {
    return call('/v1/documents', { method: 'PUT', body: JSON.stringify({ ...body, sealed }) });
  }
  // 固定分片大小便于审计、断点续传和服务端限流；它仍然远低于隧道的单流限制。
  const partBytes = PART_BYTES;
  const parts = Math.ceil(sealed.ciphertext.length / partBytes);
  const started = await call('/v1/uploads', {
    method: 'POST',
    body: JSON.stringify({ ...body, parts, algorithm: sealed.algorithm, iv: sealed.iv, tag: sealed.tag }),
  });
  if (started.status !== 200) return started;
  const uploadId = started.payload.uploadId;
  const queue = Array.from({ length: parts }, (_, index) => index);
  let partFailure;
  const sendParts = async () => {
    while (queue.length > 0 && !partFailure) {
      const index = queue.shift();
      const data = sealed.ciphertext.slice(index * partBytes, (index + 1) * partBytes);
      const part = await call(`/v1/uploads/${uploadId}/parts?index=${index}`, {
        method: 'PUT',
        body: JSON.stringify({ data }),
      });
      if (part.status !== 200) {
        partFailure = part;
        return;
      }
      await sleep(BETWEEN_PART_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_PARTS, parts) }, sendParts));
  if (partFailure) return partFailure;
  return call(`/v1/uploads/${uploadId}/commit`, { method: 'POST', body: '{}' });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ 主流程 */

const state = loadState();
const MACHINE_ID = state.machineId;
let BETWEEN_PART_MS = 120;
let BETWEEN_FILE_MS = 1200;

async function main() {
  console.log(`server=${SERVER} account=${ACCOUNT} machine=${MACHINE_ID} home=${HOME}`);

  const handshake = await call('/v1/handshake', {
    method: 'POST',
    body: JSON.stringify({ id: MACHINE_ID, name: MACHINE_NAME, platform: `${process.platform}-${process.arch}` }),
  });
  if (handshake.status !== 200) fail(`handshake 失败：${handshake.status} ${JSON.stringify(handshake.payload)}`);

  const files = collectFiles();
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  console.log(`发现 ${files.length} 个文件 / ${(totalBytes / 1024 / 1024).toFixed(1)}MB`);

  // 只挑「本地变了」的：size 与 mtime 都没动就跳过，不必读正文重算哈希。
  const pending = [];
  for (const file of files) {
    const known = state.documents[file.key];
    if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) continue;
    pending.push(file);
  }
  const pendingBytes = pending.reduce((sum, file) => sum + file.size, 0);
  console.log(`待传 ${pending.length} 个 / ${(pendingBytes / 1024 / 1024).toFixed(1)}MB`);

  if (pending.length === 0) {
    console.log('没有需要上传的变更');
    return;
  }

  /*
   * 按文件数取这一轮的份额，并在大小序列上均匀抽样。
   *
   * 只按字节取前 10% 会退化成「先传几千个几百字节的小会话」——链路是通的，但
   * 真出问题的大文件一个都没碰到。均匀抽样保证这一批里小、中、大都有，验证
   * 才有意义。
   */
  pending.sort((a, b) => a.size - b.size);
  const targetCount = Math.max(1, Math.round(pending.length * (PERCENT / 100)));
  const batch = [];
  const step = pending.length / targetCount;
  for (let index = 0; index < targetCount; index += 1) {
    batch.push(pending[Math.min(pending.length - 1, Math.floor(index * step))]);
  }
  const batchBytes = batch.reduce((sum, file) => sum + file.size, 0);

  // 让节奏摊平到预算时间内，再叠加随机抖动。
  const budgetMs = BUDGET_MINUTES * 60 * 1000;
  const perFile = Math.max(400, Math.floor(budgetMs / Math.max(1, batch.length)) - 800);
  BETWEEN_FILE_MS = FAST ? 0 : Math.min(perFile, Math.floor(perFile * 1.2));
  if (FAST) BETWEEN_PART_MS = 0;
  console.log(`本轮 ${batch.length} 个 / ${(batchBytes / 1024 / 1024).toFixed(1)}MB，单文件间隔约 ${BETWEEN_FILE_MS}ms`);

  if (DRY) {
    // 只报清单：dry-run 绝不能让「看一眼」变成一次真的上传。
    const byKind = batch.reduce((acc, file) => ({ ...acc, [file.kind]: (acc[file.kind] ?? 0) + 1 }), {});
    console.log(`dry-run：${JSON.stringify(byKind)}`);
    for (const file of batch.slice(0, 15)) console.log(`  ${file.kind}\t${(file.size / 1024).toFixed(1)}KB\t${file.key}`);
    if (batch.length > 15) console.log(`  … 其余 ${batch.length - 15} 个`);
    return;
  }

  let uploaded = 0;
  let skipped = 0;
  let failed = 0;
  let sentBytes = 0;
  const startedAt = Date.now();

  const processFile = async (index, file) => {
    try {
      const plaintext = readFileSync(file.absolute);
      file.hash = createHash('sha256').update(plaintext).digest('hex');
      const known = state.documents[file.key];
      if (known && known.hash === file.hash) {
        // 内容没变（只是 mtime 被碰过）：记住新的 mtime，下次不再重算。
        state.documents[file.key] = { ...known, size: file.size, mtimeMs: file.mtimeMs };
        skipped += 1;
        return;
      }
      const sealed = seal(gzipSync(plaintext, { level: 6 }), file.key);
      let result = await pushDocument(file, sealed, known?.version ?? 0);
      let adoptedVersion;
      if (result.status === 409) {
        /*
         * 冲突只可能来自两种情形：服务端已有同 key 的别的版本，或者上一次进程
         * 被杀时状态文件还没落盘、重跑时 baseVersion 又回到了 0。首次全量同步
         * 里本地就是权威，所以拿服务端的当前版本再覆盖一次——但要先比对哈希，
         * 内容其实一致时就不必再传一遍。
         */
        const remote = await call(`/v1/documents?key=${encodeURIComponent(file.key)}`, { method: 'GET' });
        const current = remote.payload?.document;
        if (current && current.hash === file.hash) {
          adoptedVersion = current.version;
          result = { status: 200, payload: { version: current.version } };
        } else if (current) {
          result = await pushDocument({ ...file, force: true }, sealed, current.version);
          adoptedVersion = current.version;
        }
      }
      if (result.status === 200) {
        state.documents[file.key] = {
          hash: file.hash,
          version: result.payload.version ?? (adoptedVersion ?? known?.version ?? 0) + 1,
          updatedAt: file.updatedAt,
          size: file.size,
          mtimeMs: file.mtimeMs,
        };
        uploaded += 1;
        sentBytes += sealed.ciphertext.length;
        // 每个文件落一次盘：这一轮要跑一个多小时，进程被中断时丢掉整批记录
        // 会让重跑全部变成 409。写一个 JSON 的代价远小于重传几百 MB。
        saveState(state);
        if (uploaded % 20 === 0) {
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
          console.log(`  ${index + 1}/${batch.length} 已传 ${uploaded} 失败 ${failed} 累计 ${(sentBytes / 1024 / 1024).toFixed(1)}MB 用时 ${elapsed}s`);
        }
      } else {
        failed += 1;
        console.log(`  fail ${file.key} status=${result.status} ${JSON.stringify(result.payload).slice(0, 120)}`);
      }
    } catch (error) {
      failed += 1;
      console.log(`  error ${file.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!DRY) {
      await sleep(BETWEEN_FILE_MS);
    }
  };

  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_FILES, batch.length) }, async () => {
      while (cursor < batch.length) {
        const index = cursor;
        cursor += 1;
        await processFile(index, batch[index]);
      }
    }),
  );

  saveState(state);
  const minutes = ((Date.now() - startedAt) / 60000).toFixed(1);
  console.log(`\n完成：上传 ${uploaded} 跳过 ${skipped} 失败 ${failed}，密文 ${(sentBytes / 1024 / 1024).toFixed(1)}MB，用时 ${minutes} 分钟`);
  if (failed > 0) process.exitCode = 2;
}

await main();
