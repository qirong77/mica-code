import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDocument, sealDocument, sha256Hex } from '@packages/mica-sync/index.js';

/**
 * 两台机器之间的配对：一次性邀请码认证一次 X25519 握手，换来一把**只属于这一对机器**的密钥。
 *
 * 为什么不能直接用同步口令派生出的空间密钥：知道口令的每台机器都能算出同一把密钥，
 * 于是「谁在操作这台电脑」就退化成「谁知道口令」——一个同事的机器、一台你借来同步过
 * 一次的旧笔记本，都能冒充你的控制端。所以这里另起一条信任。
 *
 * 邀请码**只做认证，不做密钥**：它派生出的 PSK 用来加密并认证整段握手，流量密钥来自
 * 双方各自生成的一次性 X25519 密钥对的共享秘密（HKDF，salt = PSK）。于是码用过、过期之后，
 * 就算有人拿到旧码和两把公钥，也算不出共享秘密——私钥从来没离开过各自的进程。
 *
 * 握手不要求 B 已经有任何控制连接：A 拿着码打开一条指向 B 的通道，把配对请求塞进去；
 * B 在心跳里枚举「谁来连过我」，用待用配对码逐个试解，解开就授权并回一句话。整个过程
 * relay 只看见「某台机器连上了另一台」，连配对码长什么样都不知道（帧里的内容全是密文）。
 *
 * 四条不变量：
 * 1. 邀请码只在本机生成、只经人手转抄，不经过 relay，用完即焚（默认 10 分钟）。
 * 2. 通道密钥只从 X25519 共享秘密派生；邀请码单独算不出它，撤销就是删掉这条记录。
 * 3. B 首次配对成功时钉住 A 的公钥：同一个控制端再来只补 ACK（同一把公钥），换一把
 *    公钥就是冒充——即使对方拿着完整的邀请码和两端机器 id。
 * 4. 控制端的身份写在**密文与认证标签里**，不靠 relay 给的通道 id；relay 换掉 channelId、
 *    搬帧或重放都会让解密/校验失败，而不是让别的机器顶上。
 */

/** 配对帧的协议版本。写在明文里也没关系：读不出来的帧会被丢掉，版本只在解开之后才看。 */
export const PAIRING_PROTOCOL = 2;

/** 邀请码默认活多久。够两台机器之间走一趟，又短到没有长期价值。 */
export const PAIRING_CODE_TTL_MS = 10 * 60_000;

/** A 等 B 回话的上限。超过就说明 B 没在用（离线、没开远程、或码已过期）。 */
const PAIR_TIMEOUT_MS = 45_000;

/** 一台机器最多留几张没用掉的邀请码。 */
const MAX_PENDING_CODES = 8;

/** 一个执行端最多记多少个控制端。 */
const MAX_CONTROLLERS = 24;

/** 一对机器的配对数上限（A 侧）。 */
const MAX_DEVICES = 24;

/** 注册节流：tick 可能一秒一次，设备在线状态刷新用不着那么勤。 */
const REGISTER_INTERVAL_MS = 20_000;

/** 没有待用邀请码时，多久问一次 relay「有没有人想连我」。 */
const SCAN_INTERVAL_MS = 1_500;

/** A 侧的握手密钥对留多久：够覆盖「ACK 丢了、用户重试同一个码」的窗口。 */
const ATTEMPT_TTL_MS = 30 * 60_000;

const CODE_PREFIX = 'MICA1';
const PSK_LABEL = 'mica-pair-v2:psk';

const errorText = (error) => (error instanceof Error ? error.message : String(error));

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function fromB64url(value) {
  return Buffer.from(String(value ?? ''), 'base64url');
}

/**
 * 邀请码：`MICA1.<机器 id 的 base64url>.<秘密的 base64url>`。
 *
 * 把执行端 id 也编进去，是为了让 A 在连之前就能确认「这个码确实是这台电脑的」——
 * 否则把一个码抄到别人机器上，只会得到一句莫名其妙的超时。
 */
export function encodePairingCode(deviceId, secret) {
  return `${CODE_PREFIX}.${b64url(String(deviceId))}.${b64url(secret)}`;
}

export function decodePairingCode(code) {
  const raw = String(code ?? '')
    .trim()
    .replace(/\s+/g, '');
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0].toUpperCase() !== CODE_PREFIX) {
    throw new Error('配对码格式不对：应当形如 MICA1.xxxx.yyyy');
  }
  const deviceId = fromB64url(parts[1]).toString('utf8').trim();
  const secret = fromB64url(parts[2]);
  if (!deviceId || deviceId.length > 128) throw new Error('配对码里的机器 id 不对');
  if (secret.length < 16) throw new Error('配对码里的秘密太短');
  return { deviceId, secret };
}

/** 邀请码 → 握手用的 PSK。它只保护/认证握手，不参与任何流量密钥。 */
const handshakeKey = (secret) => createHmac('sha256', secret).update(PSK_LABEL).digest();

/**
 * 一次握手的认证材料：协议、账号（空间）、两端 id、两把一次性公钥。
 * 双方算出的字符串必须一字不差，否则 HKDF 的 info 不同，密钥与确认码都对不上。
 */
function transcript({ accountId, deviceId, controllerId, aPub, bPub }) {
  return `mica-pair-v2:data:${PAIRING_PROTOCOL}:${accountId}:${deviceId}:${controllerId}:${aPub}:${bPub}`;
}

/** X25519 的 DER 头：只交换 32 字节裸公钥，导入时把固定头补回去。 */
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');

function newKeyPair() {
  const pair = generateKeyPairSync('x25519');
  const spki = Buffer.from(pair.publicKey.export({ type: 'spki', format: 'der' }));
  const pkcs8 = Buffer.from(pair.privateKey.export({ type: 'pkcs8', format: 'der' }));
  return { publicKey: spki.subarray(X25519_SPKI.length), privateKey: pkcs8.subarray(X25519_PKCS8.length) };
}

function sharedSecret(privateKey, peerPublicKey) {
  if (privateKey.length !== 32 || peerPublicKey.length !== 32) throw new Error('X25519 密钥长度不对');
  return diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([X25519_PKCS8, privateKey]), type: 'pkcs8', format: 'der' }),
    publicKey: createPublicKey({ key: Buffer.concat([X25519_SPKI, peerPublicKey]), type: 'spki', format: 'der' }),
  });
}

/** 共享秘密 → 数据密钥 + 确认密钥。salt 是 PSK：即使 DH 被破，不知道码也拿不到密钥。 */
function deriveHandshake(shared, psk, info) {
  const out = Buffer.from(hkdfSync('sha256', shared, psk, Buffer.from(info, 'utf8'), 64));
  return { dataKey: out.subarray(0, 32), confirmKey: out.subarray(32, 64) };
}

/** 密钥确认：只有真的算出同一份共享秘密的一方才发得出来。 */
const confirmOf = (confirmKey, info) => createHmac('sha256', confirmKey).update(info).digest();

function sameBytes(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 配对帧的 AAD：把「哪条通道、谁说的、第几句」钉死，relay 搬帧或重放都会解不开。 */
const frameAad = (channelId, from, seq) => `mica-pair-frame-v2:${channelId}:${from}:${seq}`;

function sealPairFrame(key, channelId, frame) {
  const plaintext = Buffer.from(JSON.stringify(frame.payload), 'utf8');
  return {
    seq: frame.seq,
    from: frame.from,
    sealed: sealDocument(plaintext, key, frameAad(channelId, frame.from, frame.seq)),
  };
}

function openPairFrame(key, channelId, frame) {
  try {
    const plaintext = openDocument(frame.sealed, key, frameAad(channelId, frame.from, frame.seq));
    if (plaintext.length > 8 * 1024) return null;
    const parsed = JSON.parse(plaintext.toString('utf8'));
    return parsed && typeof parsed === 'object' && typeof parsed.kind === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function readState(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function emptyState(accountId, machineId) {
  return {
    version: 2,
    accountId,
    machineId,
    codes: [],
    controllers: [],
    devices: [],
    attempts: [],
    revoked: [],
    cursors: {},
  };
}

/**
 * 创建一份配对状态机。A、B 用的是同一个模块，区别只在调用哪几个方法：
 * B 生成码、跑 `tick()`、看 `controllers()`、`revoke()`；A 用 `pair()`、看 `devices()`。
 *
 * `client` 是 `createRemoteClient()` 的实例（同步口令派生出的令牌在它里面）。配对本身
 * 不碰空间密钥，所以 relay 看到的仍然只是「两台机器连着」。
 */
export function createRemotePairing({ dataDirectory, accountId, serverUrl, machineId, name, client }) {
  const deviceId = String(machineId ?? '').trim();
  if (!deviceId) throw new Error('createRemotePairing 需要 machineId');
  if (!client) throw new Error('createRemotePairing 需要 remote client');
  const account = String(accountId ?? '').trim();
  const displayName = String(name ?? '').trim() || deviceId;
  const selfMachineId = deviceId.slice(0, 128);
  const statePath = join(dataDirectory, 'remote-pairing.json');

  const stored = readState(statePath);
  // 换口令 / 换空间 = 换账号：旧账号的配对记录不能继续用，否则拿到同一个数据目录的
  // 另一个账号会接手上一份信任关系。
  const state =
    stored && stored.version === 2 && stored.accountId === account && stored.machineId === selfMachineId
      ? {
          ...emptyState(account, selfMachineId),
          ...stored,
          codes: Array.isArray(stored.codes) ? stored.codes : [],
          controllers: Array.isArray(stored.controllers) ? stored.controllers : [],
          devices: Array.isArray(stored.devices) ? stored.devices : [],
          attempts: Array.isArray(stored.attempts) ? stored.attempts : [],
          revoked: Array.isArray(stored.revoked) ? stored.revoked : [],
          cursors: stored.cursors && typeof stored.cursors === 'object' ? stored.cursors : {},
        }
      : emptyState(account, selfMachineId);

  /** 通道 → 读到第几号；只影响配对帧的补读，不参与数据面。 */
  const cursors = new Map(Object.entries(state.cursors ?? {}).map(([key, value]) => [key, Number(value) || 0]));
  /** 配对帧的发送序号。同一个通道重配对时递增，别和上一轮撞号。 */
  const seqs = new Map();
  /** tick 里顺手记下的「对端在不在」，给界面显示用（不落盘）。 */
  const onlineByController = new Map();
  /** 通道 → 上次问它「有没有人想配对」的时间；没有新邀请码时不必一秒问一次。 */
  const probedAt = new Map();
  let registeredAt = 0;
  let lastScanAt = 0;

  function save() {
    const payload = {
      ...state,
      cursors: Object.fromEntries(cursors),
    };
    mkdirSync(dirname(statePath), { recursive: true });
    const temp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, statePath);
    try {
      // rename 保留的是临时文件的权限，这里再收一次，免得某些 umask 下变成 644。
      chmodSync(statePath, 0o600);
    } catch {
      /* Windows 上没有这个语义，忽略 */
    }
  }

  const liveCodes = () => state.codes.filter((code) => code.expiresAt > Date.now());

  function pruneCodes() {
    const alive = liveCodes().slice(-MAX_PENDING_CODES);
    state.codes = alive;
  }

  function revokedAt(id) {
    const record = state.revoked.find((item) => item.deviceId === id);
    return record ? record.at : null;
  }

  async function ensureRegistered(force = false) {
    if (!force && Date.now() - registeredAt < REGISTER_INTERVAL_MS) return;
    await client.registerDevice({
      machineId: selfMachineId,
      name: displayName,
      platform: process.platform,
    });
    registeredAt = Date.now();
  }

  function nextSeq(channelId) {
    const seq = (seqs.get(channelId) ?? 0) + 1;
    seqs.set(channelId, seq);
    return seq;
  }

  /** 邀请码：只在 B 这一侧生成，秘密连 relay 都看不到。 */
  function createCode(options = {}) {
    const ttlMs = Math.max(1_000, Number(options.ttlMs) || PAIRING_CODE_TTL_MS);
    const secret = randomBytes(32);
    const createdAt = Date.now();
    const entry = {
      id: sha256Hex(secret).slice(0, 16),
      secret: secret.toString('base64'),
      createdAt,
      expiresAt: createdAt + ttlMs,
      usedAt: 0,
    };
    state.codes.push(entry);
    pruneCodes();
    save();
    return { code: encodePairingCode(selfMachineId, secret), expiresAt: entry.expiresAt };
  }

  /**
   * B 侧：处理一次「有人想配对」。
   *
   * 用待用邀请码逐个试解，解出来的那份就是对方的请求——不需要 relay 告诉我们用的是
   * 哪个码，也就不必在明文里放任何可被关联的标识。
   */
  async function handlePairRequest(link, frame) {
    for (const pending of liveCodes()) {
      const secret = Buffer.from(pending.secret, 'base64');
      const key = handshakeKey(secret);
      const payload = openPairFrame(key, link.channelId, frame);
      if (!payload || payload.kind !== 'pair.request') continue;
      if (payload.protocol !== PAIRING_PROTOCOL) continue;
      const controllerId = String(payload.controllerId ?? '').trim().slice(0, 128);
      const aPub = String(payload.publicKey ?? '');
      if (!controllerId || Buffer.from(aPub, 'base64').length !== 32) continue;
      // 通道身份与密文里声明的身份必须一致：两边说的是同一个人，才谈得上「这一对」。
      if (link.controllerId && link.controllerId !== controllerId) continue;
      const existing = state.controllers.find((item) => item.deviceId === controllerId);
      // 公钥钉死：已配对的控制端只能用**最初那把**公钥重来（ACK 丢了）。换一把公钥就是
      // 冒充——哪怕邀请码还没过期、机器 id 也抄对了。要换密钥只能先在界面上撤销再配对。
      if (existing && existing.aPub !== aPub) continue;
      // 一次性：用过的码只对同一次握手补 ACK，别的一律不认。
      if (pending.usedAt && !(pending.controllerId === controllerId && existing?.aPub === aPub)) continue;
      const revoked = revokedAt(controllerId);
      if (revoked !== null && revoked >= pending.createdAt) continue;

      const pairCursor = Math.max(existing?.cursor ?? 0, cursors.get(link.channelId) ?? 0);
      // 同一个公钥重来时，回同一把 bPub 与同一个确认码：这就是「补 ACK」，密钥不变。
      let record = existing && existing.bPub && existing.confirm ? { ...existing } : null;
      if (!record) {
        const ephemeral = newKeyPair();
        const bPub = ephemeral.publicKey.toString('base64');
        const info = transcript({ accountId: account, deviceId: selfMachineId, controllerId, aPub, bPub });
        let keys;
        try {
          keys = deriveHandshake(sharedSecret(ephemeral.privateKey, Buffer.from(aPub, 'base64')), key, info);
        } catch {
          // 坏公钥（长度对但不是合法 X25519 点、共享秘密为 0）：当作这帧不存在。
          continue;
        }
        // ephemeral.privateKey 用完即弃：不落盘、不进任何一帧。
        record = {
          deviceId: controllerId,
          name: String(payload.name ?? '').trim().slice(0, 120) || controllerId,
          platform: String(payload.platform ?? '').trim().slice(0, 40),
          aPub,
          bPub,
          confirm: confirmOf(keys.confirmKey, info).toString('base64'),
          key: keys.dataKey.toString('base64'),
          pairedAt: Date.now(),
        };
      }
      record.channelId = link.channelId;
      // 配对帧占掉的游标：数据面从这之后开始读，就不会把配对帧当成解不开的业务帧。
      record.cursor = pairCursor;
      record.lastPairedAt = Date.now();
      state.controllers = [
        ...state.controllers.filter((item) => item.deviceId !== controllerId),
        record,
      ].slice(-MAX_CONTROLLERS);
      if (!pending.usedAt) {
        pending.usedAt = Date.now();
        pending.controllerId = controllerId;
      }
      save();
      const seq = nextSeq(link.channelId);
      await client.sendFrame(
        link.channelId,
        sealPairFrame(key, link.channelId, {
          seq,
          from: 'device',
          payload: {
            kind: 'pair.ok',
            protocol: PAIRING_PROTOCOL,
            deviceId: selfMachineId,
            name: displayName,
            aPub: record.aPub,
            bPub: record.bPub,
            confirm: record.confirm,
            at: Date.now(),
          },
        }),
      );
      onlineByController.set(controllerId, true);
      return record;
    }
    return null;
  }

  /**
   * B 侧心跳里调用：枚举连过自己的通道，处理还没配对的请求。
   *
   * 已配对的通道只在「有新的邀请码」时才顺带看一眼——那是 A 拿新码重配（换密钥）的
   * 情形；平时数据面由调用方自己读，这里不掺和。
   *
   * 没有待用邀请码时也不需要每次都问 relay：那只是「顺便看看有没有人想连我」，
   * 一两秒一次足够，心跳再快也不必把同一份空目录翻来覆去地查。
   */
  async function tick(options = {}) {
    const waitMs = Math.max(0, Math.min(2_000, Number(options.waitMs) || 0));
    const signal = options.signal;
    if (signal?.aborted) return { paired: [], requests: 0, pendingCodes: liveCodes().length };
    const scanIntervalMs = Math.max(0, Number(options.scanIntervalMs ?? SCAN_INTERVAL_MS) || 0);
    if (liveCodes().length === 0 && Date.now() - lastScanAt < scanIntervalMs) {
      return { paired: [], requests: 0, pendingCodes: 0, skipped: true };
    }
    lastScanAt = Date.now();
    await ensureRegistered();
    let links;
    try {
      links = await client.listChannels(selfMachineId);
    } catch (error) {
      // relay 是内存态：它重启过之后就不认得这台设备了，补一次注册再来。
      if (error?.status !== 404) throw error;
      await ensureRegistered(true);
      links = await client.listChannels(selfMachineId);
    }
    const codes = liveCodes();
    const paired = [];
    let requests = 0;
    let waited = 0;
    for (const link of links) {
      if (!link || typeof link.channelId !== 'string') continue;
      if (signal?.aborted) break;
      const known = state.controllers.find((item) => item.deviceId === link.controllerId);
      if (known) {
        onlineByController.set(known.deviceId, Boolean(link.peerOnline));
        if (known.channelId !== link.channelId) {
          known.channelId = link.channelId;
          // 换了通道就是换了游标：新通道从 0 开始，别拿旧通道的进度去挡它。
          known.cursor = cursors.get(link.channelId) ?? 0;
          save();
        }
        // 有邀请码时也看一眼已知通道：A 拿新码来换密钥走的还是原来那条通道。
        if (codes.length === 0) continue;
      }
      // 同一条通道不必每个心跳都问一次：配对请求会等几十秒，一秒级别的轮询是白花。
      // 新出现（没问过）的通道不受这条限制，所以第一次发现永远是即时的。
      const lastProbe = probedAt.get(link.channelId) ?? 0;
      if (lastProbe && Date.now() - lastProbe < scanIntervalMs) continue;
      probedAt.set(link.channelId, Date.now());
      const since = cursors.get(link.channelId) ?? 0;
      try {
        // 只在第一条通道上允许挂一会儿：这条链路是「有人正等着」的路径，其余通道
        // 立刻返回即可，免得一次心跳被好几个死通道拖住。
        const result = await client.pollFrames(link.channelId, {
          since,
          role: 'device',
          waitMs: known || waited > 0 ? 0 : waitMs,
          ...(signal ? { signal } : {}),
        });
        cursors.set(link.channelId, result.cursor ?? since);
        waited += 1;
        for (const frame of result.frames ?? []) {
          if (frame.from !== 'controller') continue;
          requests += 1;
          const record = await handlePairRequest(link, frame);
          if (record) paired.push({ deviceId: record.deviceId, name: record.name });
        }
      } catch (error) {
        if (signal?.aborted) break;
        // 一条通道出问题（被关、被回收、回话时通道没了）不该让别的控制端一起卡住。
        if (error?.status === 404 || error?.status === 410) {
          cursors.delete(link.channelId);
          continue;
        }
        throw error;
      }
    }
    // 通道是短命的：清掉已经不在列表里的游标，别让本地状态一直长。
    const live = new Set(links.map((link) => link.channelId));
    for (const id of [...cursors.keys()]) if (!live.has(id)) cursors.delete(id);
    for (const id of [...probedAt.keys()]) if (!live.has(id)) probedAt.delete(id);
    state.cursors = Object.fromEntries(cursors);
    if (paired.length > 0 || codes.length > 0) save();
    return { paired, requests, pendingCodes: liveCodes().length };
  }

  /**
   * A 侧：拿邀请码跟执行端配对。
   *
   * 不要求 B 在线等在那儿——帧会留在 relay 上（通道闲置 6 小时），B 的心跳下一次枚举
   * 就会看到。但 A 这边不可能无限等，所以超时如实返回失败，并说明可以重试同一个码。
   */
  async function pair(deviceFromInput, code, options = {}) {
    const target = String(deviceFromInput ?? '').trim();
    if (!target) throw new Error('缺少执行端设备 id');
    let decoded;
    try {
      decoded = decodePairingCode(code);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
    if (decoded.deviceId !== target) {
      return { ok: false, error: '这个配对码属于另一台电脑，请确认选的是同一台机器' };
    }
    const timeoutMs = Math.max(1_000, Number(options.timeoutMs) || PAIR_TIMEOUT_MS);
    const handshake = handshakeKey(decoded.secret);
    // 同一个码的重试必须用**同一把**一次性公钥，否则 B 会把它当成另一个冒充者而拒绝
    // （B 只对首次成功时钉住的那把公钥补 ACK）。私钥只在本机、只在重试窗口内。
    const attemptKey = sha256Hex(`${target}\u0000${sha256Hex(decoded.secret).slice(0, 16)}`);
    let attempt = state.attempts.find((item) => item.key === attemptKey && item.expiresAt > Date.now());
    if (!attempt) {
      const ephemeral = newKeyPair();
      attempt = {
        key: attemptKey,
        target,
        privateKey: ephemeral.privateKey.toString('base64'),
        publicKey: ephemeral.publicKey.toString('base64'),
        createdAt: Date.now(),
        expiresAt: Date.now() + ATTEMPT_TTL_MS,
      };
      const alive = state.attempts.filter((item) => item.key !== attemptKey && item.expiresAt > Date.now());
      state.attempts = [...alive, attempt].slice(-4);
      save();
    }
    const aPub = attempt.publicKey;

    let opened;
    try {
      // 带上 controllerId：一对机器一条通道，与别的控制端互不影响，也不会被别人顶掉。
      opened = await client.openChannel(target, 'controller', selfMachineId, selfMachineId);
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : null;
      if (status === 404) {
        return { ok: false, error: '这台电脑还没连上同步服务：先在那台机器上启用「允许其他设备连接」' };
      }
      return { ok: false, error: `连不上同步服务：${errorText(error)}` };
    }

    const request = {
      kind: 'pair.request',
      protocol: PAIRING_PROTOCOL,
      controllerId: selfMachineId,
      publicKey: aPub,
      name: displayName,
      platform: process.platform,
      at: Date.now(),
    };
    const sent = await client.sendFrame(
      opened.channelId,
      sealPairFrame(handshake, opened.channelId, {
        seq: nextSeq(opened.channelId),
        from: 'controller',
        payload: request,
      }),
    );

    const deadline = Date.now() + timeoutMs;
    // 从**自己这句话之后**开始读：同一个通道上可能还留着上一轮（甚至上一个码）的
    // pair.ok，那不是这一次的回答，拿它当成功等于在复述历史。
    let since = sent?.cursor ?? opened.cursor ?? 0;
    try {
      while (Date.now() < deadline) {
        if (options.signal?.aborted) return { ok: false, error: '已取消配对' };
        const waitMs = Math.min(8_000, Math.max(500, deadline - Date.now()));
        const result = await client.pollFrames(opened.channelId, {
          since,
          role: 'controller',
          waitMs,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        since = result.cursor ?? since;
        for (const frame of result.frames ?? []) {
          if (frame.from !== 'device') continue;
          const reply = openPairFrame(handshake, opened.channelId, frame);
          if (!reply || reply.kind !== 'pair.ok') continue;
          if (reply.protocol !== PAIRING_PROTOCOL) continue;
          if (reply.deviceId !== target) continue;
          // 回话必须是对**这一次**握手的回答：回显的公钥不对，就是把别的请求的 ACK 搬来了。
          if (reply.aPub !== aPub) continue;
          const bPub = Buffer.from(String(reply.bPub ?? ''), 'base64');
          if (bPub.length !== 32) continue;
          let dataKey;
          try {
            const info = transcript({ accountId: account, deviceId: target, controllerId: selfMachineId, aPub, bPub: reply.bPub });
            const keys = deriveHandshake(
              sharedSecret(Buffer.from(attempt.privateKey, 'base64'), bPub),
              handshake,
              info,
            );
            // 确认码只有真的算出同一份共享秘密的一方才发得出来：密钥不匹配就在这里断掉。
            const expected = confirmOf(keys.confirmKey, info);
            if (!sameBytes(expected, Buffer.from(String(reply.confirm ?? ''), 'base64'))) continue;
            dataKey = keys.dataKey;
          } catch {
            continue;
          }
          const record = {
            deviceId: target,
            name: String(reply.name ?? '').trim().slice(0, 120) || target,
            channelId: opened.channelId,
            cursor: result.cursor ?? 0,
            aPub,
            bPub: reply.bPub,
            key: dataKey.toString('base64'),
            pairedAt: Date.now(),
          };
          state.devices = [...state.devices.filter((item) => item.deviceId !== target), record].slice(-MAX_DEVICES);
          // 私钥留在 attempt 里到期自动消失：同一把公钥的重试要能被 B 认成「补 ACK」，
          // 换一把公钥就变成冒充。它只在本机、只在这个短窗口内。
          save();
          return {
            ok: true,
            device: { deviceId: record.deviceId, name: record.name },
            channelId: opened.channelId,
            cursor: result.cursor ?? 0,
          };
        }
      }
    } catch (error) {
      if (options.signal?.aborted) return { ok: false, error: '已取消配对' };
      const status = typeof error?.status === 'number' ? error.status : null;
      if (status === 404 || status === 410) {
        return { ok: false, retry: true, error: '通道被关掉了（可能刚被撤销或服务重启过），请再试一次' };
      }
      return { ok: false, error: `配对中断：${errorText(error)}` };
    }
    return {
      ok: false,
      retry: true,
      error: '执行端没有回话：确认那台电脑开着、已启用远程访问、配对码还在有效期内。若这台电脑已经和对方的另一台机器配对过，需要先在那台电脑上撤销再配对；同一个码可以直接重试',
    };
  }

  /** B 侧：已授权的控制端。 */
  function controllers() {
    return state.controllers.map((item) => ({
      deviceId: item.deviceId,
      name: item.name,
      platform: item.platform,
      pairedAt: item.pairedAt,
      channelId: item.channelId,
      cursor: item.cursor ?? 0,
      /** 钉住的握手公钥（公开材料，排障用）。 */
      publicKey: item.aPub ?? '',
      online: onlineByController.get(item.deviceId) ?? null,
    }));
  }

  /** A 侧：已配对的执行端。 */
  function devices() {
    return state.devices.map((item) => ({
      deviceId: item.deviceId,
      name: item.name,
      pairedAt: item.pairedAt,
      channelId: item.channelId,
      cursor: item.cursor ?? 0,
      /** 这次握手的双方公钥（公开材料，排障用）。 */
      publicKey: item.aPub ?? '',
      peerPublicKey: item.bPub ?? '',
    }));
  }

  /**
   * B 侧撤销一个控制端。
   *
   * 删掉记录就是撤销的全部：密钥只存在这两台机器上，relay 手上没有能吊销的东西。
   * 顺手关掉那条通道，让还挂着的长轮询立刻醒过来、A 马上看到「已断开」。
   */
  async function revoke(controllerId) {
    const id = String(controllerId ?? '').trim();
    if (!id) throw new Error('缺少要撤销的控制端 id');
    const record = state.controllers.find((item) => item.deviceId === id);
    state.controllers = state.controllers.filter((item) => item.deviceId !== id);
    state.revoked = [...state.revoked.filter((item) => item.deviceId !== id), { deviceId: id, at: Date.now() }];
    onlineByController.delete(id);
    save();
    if (record?.channelId) {
      try {
        await client.closeChannel(record.channelId);
      } catch {
        /* 通道可能早就被回收了，撤销本身已经生效 */
      }
    }
    return { ok: true, removed: Boolean(record) };
  }

  /** A 侧：忘掉一台已配对的执行端（换机器、不想再连了）。 */
  function forget(id) {
    const target = String(id ?? '').trim();
    state.devices = state.devices.filter((item) => item.deviceId !== target);
    save();
    return { ok: true };
  }

  /**
   * 这条通道该用哪把钥匙。
   *
   * `role` 是**问的人**在这一对里的身份：B 问 `'device'`（拿 A 的密钥），A 问
   * `'controller'`（拿 B 的密钥）。两边算出来的是同一把，AAD 里的方向与序号负责区分
   * 谁在说话。没配对过就是 null——没有「默认钥匙」，也不回落到同步口令派生出的密钥。
   */
  function keysFor(id, role = 'controller') {
    const target = String(id ?? '').trim();
    if (role !== 'device' && role !== 'controller') return null;
    const record =
      role === 'device'
        ? state.controllers.find((item) => item.deviceId === target)
        : state.devices.find((item) => item.deviceId === target);
    if (!record) return null;
    return {
      encryptionKey: Buffer.from(record.key, 'base64'),
      role,
      deviceId: record.deviceId,
      name: record.name ?? record.deviceId,
      channelId: record.channelId ?? '',
      /** 这条通道上已经处理过的配对帧游标：数据面从它之后开始读。 */
      cursor: record.cursor ?? 0,
      pairedAt: record.pairedAt ?? 0,
    };
  }

  return {
    machineId: selfMachineId,
    accountId: account,
    serverUrl: String(serverUrl ?? ''),
    createCode,
    pair,
    tick,
    controllers,
    devices,
    revoke,
    forget,
    keysFor,
  };
}
