import { createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer } from '@apps/sync/server/src/server.js';
import {
  createRemoteInbox,
  createRemoteClient,
  deriveSpaceKeys,
  openDocument,
  remoteFrameKey,
  sealDocument,
  sealRemoteFrame,
  type RemoteClient,
} from '@packages/mica-sync/index.js';
import {
  createRemotePairing,
  decodePairingCode,
  encodePairingCode,
  PAIRING_PROTOCOL,
} from './remote-pairing.js';

/**
 * 配对的端到端测试：两台机器 + 真实的 HTTP relay，但没有任何真实子进程。
 *
 * 这里钉的是「信任从哪来」这件事本身：
 * 1. 码是一次性的、短命的；重复用、过期用都不给授权。
 * 2. **流量密钥只来自一次 X25519 握手**：码只认证握手，所以拿着旧码 + 两把公钥也推不出密钥。
 * 3. B 钉住 A 的公钥：同一个机器 id 换一把公钥就是冒充，有码也白搭。
 * 4. 撤销是删掉一把钥匙，不依赖 relay 配合；撤销前的码不能把访问权复活。
 * 5. 一个执行端可以同时被多个控制端配对，撤一个不影响另一个。
 */

type Harness = {
  baseUrl: string;
  dataDirectory: string;
  close: () => Promise<void>;
};

async function startServer(): Promise<Harness> {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'mica-pairing-'));
  const { server } = createSyncServer({ dataDirectory });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    dataDirectory,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type PairingOptions = {
  dataDirectory: string;
  accountId: string;
  baseUrl: string;
  machineId: string;
  name: string;
  client: RemoteClient;
};

function makePairing(options: PairingOptions) {
  return createRemotePairing({
    dataDirectory: options.dataDirectory,
    accountId: options.accountId,
    serverUrl: options.baseUrl,
    machineId: options.machineId,
    name: options.name,
    client: options.client,
  });
}

/**
 * A 在等回话的时候，B 得在跑心跳。真实环境里那是两条独立的心跳循环，
 * 测试里用「一边等、一边 tick」把这两条时间线并起来。
 */
async function pairWhileTicking(
  controller: ReturnType<typeof makePairing>,
  device: ReturnType<typeof makePairing>,
  deviceId: string,
  code: string,
  options: { timeoutMs?: number } = {},
) {
  let settled = false;
  const pending = controller.pair(deviceId, code, { timeoutMs: options.timeoutMs ?? 5_000 }).then(
    (value) => {
      settled = true;
      return value;
    },
    (error) => {
      settled = true;
      throw error;
    },
  );
  const deadline = Date.now() + (options.timeoutMs ?? 5_000) + 2_000;
  while (!settled && Date.now() < deadline) {
    await device.tick({ scanIntervalMs: 0 });
    await sleep(20);
  }
  return pending;
}

describe('remote pairing', () => {
  let harness: Harness;
  let dirA: string;
  let dirB: string;

  beforeEach(async () => {
    harness = await startServer();
    dirA = mkdtempSync(join(tmpdir(), 'mica-pair-a-'));
    dirB = mkdtempSync(join(tmpdir(), 'mica-pair-b-'));
  });

  afterEach(async () => {
    await harness.close();
    rmSync(harness.dataDirectory, { recursive: true, force: true });
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  function space(passphrase = 'pairing-test-passphrase') {
    return deriveSpaceKeys(passphrase, 'default');
  }

  /** B = 执行端（家里的 Mac），A = 控制端（公司那台）。 */
  function machines(passphrase = 'pairing-test-passphrase') {
    const keys = space(passphrase);
    const clientFor = () => createRemoteClient({ serverUrl: harness.baseUrl, token: keys.token });
    const deviceClient = clientFor();
    const controllerClient = clientFor();
    const device = makePairing({
      dataDirectory: dirB,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-home',
      name: '家里的 Mac',
      client: deviceClient,
    });
    const controller = makePairing({
      dataDirectory: dirA,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-office',
      name: '公司 iMac',
      client: controllerClient,
    });
    return { keys, device, controller, clientFor, deviceClient, controllerClient };
  }

  it('B 生成一次码，A 拿它换到一把只属于这两台机器的密钥', async () => {
    const { device, controller } = machines();
    await device.tick();
    const { code, expiresAt } = device.createCode();
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(code.startsWith('MICA1.')).toBe(true);
    // 码里带着执行端 id：抄错机器时 A 立刻能说不，而不是傻等超时。
    expect(decodePairingCode(code).deviceId).toBe('machine-home');

    const result = await pairWhileTicking(controller, device, 'machine-home', code);
    expect(result).toMatchObject({ ok: true, device: { deviceId: 'machine-home', name: '家里的 Mac' } });

    expect(controller.devices()).toHaveLength(1);
    expect(device.controllers()).toMatchObject([{ deviceId: 'machine-office', name: '公司 iMac' }]);

    const asController = controller.keysFor('machine-home', 'controller');
    const asDevice = device.keysFor('machine-office', 'device');
    expect(asController?.encryptionKey).toEqual(asDevice?.encryptionKey);
    expect(asController?.channelId).toBe(asDevice?.channelId);
    // 这把钥匙不是同步口令派生出来的那把：拿到口令也算不出它。
    expect(asController?.encryptionKey).not.toEqual(space().encryptionKey);
  });

  it('码只用一次：另一个控制端拿同一个码换不到访问权', async () => {
    const { keys, device, controller, clientFor } = machines();
    await device.tick();
    const { code } = device.createCode();
    await pairWhileTicking(controller, device, 'machine-home', code);
    expect(device.controllers()).toHaveLength(1);

    const intruder = makePairing({
      dataDirectory: mkdtempSync(join(tmpdir(), 'mica-pair-c-')),
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-other',
      name: '借来的笔记本',
      client: clientFor(),
    });
    const second = await pairWhileTicking(intruder, device, 'machine-home', code, { timeoutMs: 800 });
    expect(second).toMatchObject({ ok: false });
    expect(device.controllers()).toHaveLength(1);
    expect(intruder.keysFor('machine-home', 'controller')).toBeNull();
  });

  it('拿到旧邀请码和两把公开公钥也推不出流量密钥；原 A 用同一个码重试照常成功', async () => {
    const { keys, device, controller } = machines();
    await device.tick();
    const { code } = device.createCode();
    expect(await pairWhileTicking(controller, device, 'machine-home', code)).toMatchObject({ ok: true });

    const peer = controller.keysFor('machine-home', 'controller')!;
    const deviceSide = device.keysFor('machine-office', 'device')!;
    const mine = controller.devices()[0] as { publicKey: string; peerPublicKey: string };
    // 这些全是公开材料：机器 id、两把公钥、协议版本；账号由同步口令算出，也在威胁模型里。
    const { publicKey: aPub, peerPublicKey: bPub } = mine;
    expect(aPub).toBeTruthy();
    expect(bPub).toBeTruthy();

    const payload = { kind: 'workspaces.get' as const, queryId: 'q1' };
    const channelId = peer.channelId;
    const frame = sealRemoteFrame({ encryptionKey: peer.encryptionKey }, channelId, {
      seq: 1,
      from: 'controller',
      payload,
    });
    const aad = remoteFrameKey(channelId, 'controller', 1);
    // 真钥匙（B 那一侧）当然打得开。
    expect(JSON.parse(openDocument(frame.sealed, deviceSide.encryptionKey, aad).toString('utf8'))).toMatchObject(
      payload,
    );

    const secret = decodePairingCode(code).secret;
    const psk = createHmac('sha256', secret).update('mica-pair-v2:psk').digest();
    const info = `mica-pair-v2:data:${PAIRING_PROTOCOL}:${keys.accountId}:machine-home:machine-office:${aPub}:${bPub}`;
    const aPubBytes = Buffer.from(aPub, 'base64');
    const bPubBytes = Buffer.from(bPub, 'base64');
    // 冒充者能做的「最好」一步：用自己的私钥和 A 的公开公钥算一次 DH——那是它自己的秘密，不是这一对的。
    const attacker = generateKeyPairSync('x25519');
    const attackerShared = diffieHellman({
      privateKey: attacker.privateKey,
      publicKey: createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), aPubBytes]),
        type: 'spki',
        format: 'der',
      }),
    });
    const leaks = [
      // 上一版的静态派生：HMAC(码, 两端 id)。现在它什么都不是。
      createHmac('sha256', secret).update('mica-pair-v1:data:machine-home:machine-office').digest(),
      psk,
      Buffer.from(hkdfSync('sha256', attackerShared, psk, Buffer.from(info, 'utf8'), 32)),
      // 用两把公钥拼出「共享秘密」的各种想当然写法。
      Buffer.from(hkdfSync('sha256', Buffer.concat([aPubBytes, bPubBytes]), psk, Buffer.from(info, 'utf8'), 32)),
      Buffer.from(
        hkdfSync('sha256', createHmac('sha256', psk).update(Buffer.concat([aPubBytes, bPubBytes])).digest(), psk, Buffer.from(info, 'utf8'), 32),
      ),
    ];
    for (const candidate of leaks) {
      expect(() => openDocument(frame.sealed, candidate, aad)).toThrow();
    }

    // 同一个码重试还是那把钥匙：老代码的重试路径没被这次改动打断。
    expect(await pairWhileTicking(controller, device, 'machine-home', code)).toMatchObject({ ok: true });
    expect(controller.keysFor('machine-home', 'controller')?.encryptionKey).toEqual(peer.encryptionKey);
  });

  it('码还没过期也不行：同一个机器 id 换一把公钥就是冒充（公钥钉死）', async () => {
    const { keys, device, controller } = machines();
    await device.tick();
    const { code } = device.createCode();
    expect(await pairWhileTicking(controller, device, 'machine-home', code)).toMatchObject({ ok: true });
    const key = device.keysFor('machine-office', 'device')?.encryptionKey;

    // 冒充者：抄到了码、也知道对方机器 id，于是用同一个 controllerId 生成自己的密钥对。
    const imposter = makePairing({
      dataDirectory: mkdtempSync(join(tmpdir(), 'mica-pair-g-')),
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-office',
      name: '公司 iMac',
      client: createRemoteClient({ serverUrl: harness.baseUrl, token: keys.token }),
    });
    expect(await pairWhileTicking(imposter, device, 'machine-home', code, { timeoutMs: 900 })).toMatchObject({
      ok: false,
    });
    expect(imposter.keysFor('machine-home', 'controller')).toBeNull();
    expect(device.controllers()).toHaveLength(1);
    expect(device.keysFor('machine-office', 'device')?.encryptionKey).toEqual(key);
  });

  it('A 没收到回话（ACK 丢了）可以用同一个码重试，且只对它自己重发', async () => {
    const keys = space();
    const baseDevice = createRemoteClient({ serverUrl: harness.baseUrl, token: keys.token });
    let acks = 0;
    const device = makePairing({
      dataDirectory: dirB,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-home',
      name: '家里的 Mac',
      client: {
        ...baseDevice,
        sendFrame: async (channelId: string, frame: Parameters<typeof baseDevice.sendFrame>[1]) => {
          if (frame.from === 'device') acks += 1;
          return baseDevice.sendFrame(channelId, frame);
        },
      },
    });
    const controller = makePairing({
      dataDirectory: dirA,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-office',
      name: '公司 iMac',
      client: createRemoteClient({ serverUrl: harness.baseUrl, token: keys.token }),
    });
    await device.tick();
    const { code } = device.createCode();
    expect(await pairWhileTicking(controller, device, 'machine-home', code)).toMatchObject({ ok: true });
    expect(acks).toBe(1);
    const key = controller.keysFor('machine-home', 'controller')?.encryptionKey;

    // 同一个 controllerId、同一个码：派生出的密钥一模一样，B 认得出这是重试并重发 pair.ok。
    expect(await pairWhileTicking(controller, device, 'machine-home', code)).toMatchObject({ ok: true });
    // 这一次的回话是 B 新发的，不是 A 从通道历史里翻出来的旧帧（A 从自己那句话之后才开始读）。
    expect(acks).toBe(2);
    expect(controller.keysFor('machine-home', 'controller')?.encryptionKey).toEqual(key);
    expect(device.controllers()).toHaveLength(1);
  });

  it('过期的码换不到东西，也不会留在本地状态里', async () => {
    const { device, controller } = machines();
    await device.tick();
    const { code } = device.createCode({ ttlMs: 1_000 });
    await sleep(1_200);
    const result = await pairWhileTicking(controller, device, 'machine-home', code, { timeoutMs: 600 });
    expect(result).toMatchObject({ ok: false });
    expect(device.controllers()).toEqual([]);
    expect(controller.devices()).toEqual([]);
    const after = await device.tick();
    expect(after.pendingCodes).toBe(0);
  });

  it('重复 tick 与重复投递都是幂等的', async () => {
    const { device, controller } = machines();
    await device.tick();
    const { code } = device.createCode();
    await pairWhileTicking(controller, device, 'machine-home', code);
    const keys = controller.keysFor('machine-home', 'controller');

    await device.tick();
    await device.tick();
    expect(device.controllers()).toHaveLength(1);
    expect(controller.devices()).toHaveLength(1);
    expect(controller.keysFor('machine-home', 'controller')?.encryptionKey).toEqual(keys?.encryptionKey);
  });

  it('撤销之后那把钥匙立刻作废，且撤销前发出的码不能把它复活', async () => {
    const { device, controller } = machines();
    await device.tick();
    // 撤销前先备一张没人用过的码：撤销之后它不该还能把关系接回来。
    const stale = device.createCode();
    await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);
    expect(device.controllers()).toHaveLength(1);

    await device.revoke('machine-office');
    expect(device.controllers()).toEqual([]);
    expect(device.keysFor('machine-office', 'device')).toBeNull();

    // A 那边还留着旧钥匙，但 B 已经不认它了：数据面不会再有对端。
    expect(controller.keysFor('machine-home', 'controller')).not.toBeNull();

    const retry = await pairWhileTicking(controller, device, 'machine-home', stale.code, { timeoutMs: 600 });
    expect(retry).toMatchObject({ ok: false });
    expect(device.controllers()).toEqual([]);
  });

  it('撤销之后重新发码，是用户明确的再次授权', async () => {
    const { device, controller } = machines();
    await device.tick();
    const first = await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);
    expect(first).toMatchObject({ ok: true });
    expect(device.keysFor('machine-office', 'device')).not.toBeNull();
    await device.revoke('machine-office');

    const second = await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);
    expect(second).toMatchObject({ ok: true });
    expect(device.controllers()).toHaveLength(1);
  });

  it('知道同步口令的别的设备拿不到配对密钥，也挤不进已配对的通道', async () => {
    const { keys, device, controller, clientFor } = machines();
    await device.tick();
    await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);

    // 同账号、同口令的第三台机器：它能看见设备、能枚举通道（relay 只按账号隔离），
    // 但它没有码，也就拿不到那把钥匙。
    const stranger = makePairing({
      dataDirectory: mkdtempSync(join(tmpdir(), 'mica-pair-d-')),
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-stranger',
      name: '同一口令的旧笔记本',
      client: clientFor(),
    });
    expect(stranger.keysFor('machine-home', 'controller')).toBeNull();
    const strangerClient = clientFor();
    const channels = await strangerClient.listChannels('machine-home');
    expect(channels.length).toBeGreaterThan(0);
    expect(channels.some((channel) => channel.controllerId === 'machine-office')).toBe(true);

    // 它往 A 的通道里塞一帧（用自己知道的同步密钥），B 的配对逻辑解不开、也不会认它。
    const target = channels.find((channel) => channel.controllerId === 'machine-office')!;
    await strangerClient.sendFrame(
      target.channelId,
      sealRemoteFrame(keys, target.channelId, {
        seq: 1,
        from: 'controller',
        payload: { kind: 'workspaces.get', queryId: 'forged' },
      }),
    );
    await device.tick();
    expect(device.controllers().map((entry: { deviceId: string }) => entry.deviceId)).toEqual(['machine-office']);

    // 同步口令派生出的密钥不是这对机器的通道密钥：拿它加密的东西，A 的真钥匙打不开。
    const pairKey = controller.keysFor('machine-home', 'controller')!.encryptionKey;
    const forged = sealDocument(Buffer.from('{"kind":"turn.start"}', 'utf8'), keys.encryptionKey, 'mica-forged');
    expect(() => openDocument(forged, pairKey, 'mica-forged')).toThrow();
  });

  it('跨账号什么都看不见，也开不了通道', async () => {
    const { device } = machines();
    const outsiderKeys = deriveSpaceKeys('completely-different-passphrase', 'default');
    const outsiderClient = createRemoteClient({ serverUrl: harness.baseUrl, token: outsiderKeys.token });
    const outsider = makePairing({
      dataDirectory: mkdtempSync(join(tmpdir(), 'mica-pair-e-')),
      accountId: outsiderKeys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-outsider',
      name: '别的账号',
      client: outsiderClient,
    });
    await device.tick();
    const { code } = device.createCode();
    expect(await outsiderClient.listDevices()).toEqual([]);
    const result = await outsider.pair('machine-home', code, { timeoutMs: 500 });
    expect(result).toMatchObject({ ok: false });
    expect(device.controllers()).toEqual([]);
  });

  it('一个执行端可以同时被多个控制端配对，撤一个不影响另一个', async () => {
    const { keys, device, controller, clientFor } = machines();
    await device.tick();
    const laptop = makePairing({
      dataDirectory: mkdtempSync(join(tmpdir(), 'mica-pair-f-')),
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-laptop',
      name: '笔记本',
      client: clientFor(),
    });

    const first = await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);
    const second = await pairWhileTicking(laptop, device, 'machine-home', device.createCode().code);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    expect(device.controllers().map((entry: { deviceId: string }) => entry.deviceId).sort()).toEqual([
      'machine-laptop',
      'machine-office',
    ]);

    await device.revoke('machine-laptop');
    expect(device.controllers().map((entry: { deviceId: string }) => entry.deviceId)).toEqual(['machine-office']);
    expect(controller.keysFor('machine-home', 'controller')).not.toBeNull();
    expect(laptop.keysFor('machine-home', 'controller')).not.toBeNull();
  });

  it('换进程重来一次，配对记录与密钥都还在', async () => {
    const { keys, device, controller, clientFor } = machines();
    await device.tick();
    await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);
    const before = controller.keysFor('machine-home', 'controller')!;

    const restarted = makePairing({
      dataDirectory: dirA,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-office',
      name: '公司 iMac',
      client: clientFor(),
    });
    expect(restarted.devices()).toHaveLength(1);
    expect(restarted.keysFor('machine-home', 'controller')?.encryptionKey).toEqual(before.encryptionKey);

    const restartedDevice = makePairing({
      dataDirectory: dirB,
      accountId: keys.accountId,
      baseUrl: harness.baseUrl,
      machineId: 'machine-home',
      name: '家里的 Mac',
      client: clientFor(),
    });
    expect(restartedDevice.controllers()).toHaveLength(1);
    expect(restartedDevice.keysFor('machine-office', 'device')?.encryptionKey).toEqual(before.encryptionKey);
  });

  it('配对之后的业务帧用 keysFor 给的钥匙收发，配对帧不会挡路', async () => {
    // 这一段就是父层数据面的用法：keysFor 拿钥匙，openChannel 打开自己那一侧，
    // 用 keysFor 给的 cursor 起步，配对阶段的几帧就被跳过去了。
    const { device, controller, deviceClient, controllerClient } = machines();
    await device.tick();
    await pairWhileTicking(controller, device, 'machine-home', device.createCode().code);

    const deviceSide = device.keysFor('machine-office', 'device')!;
    const controllerSide = controller.keysFor('machine-home', 'controller')!;
    expect(deviceSide.cursor).toBeGreaterThan(0);

    const opened = await deviceClient.openChannel('machine-home', 'device', 'machine-home', 'machine-office');
    expect(opened.channelId).toBe(deviceSide.channelId);

    const waiting = deviceClient.pollFrames(opened.channelId, {
      since: deviceSide.cursor,
      role: 'device',
      waitMs: 5_000,
    });
    await sleep(30);
    await controllerClient.sendFrame(
      controllerSide.channelId,
      sealRemoteFrame(controllerSide, controllerSide.channelId, {
        seq: 1,
        from: 'controller',
        payload: { kind: 'workspaces.get', queryId: 'q1' },
      }),
    );

    const delivered = await waiting;
    expect(delivered.frames).toHaveLength(1);
    const inbox = createRemoteInbox(deviceSide, deviceSide.channelId);
    expect(delivered.peerOnline).toBe(true);
    expect(inbox.read(delivered.frames)[0]?.payload).toMatchObject({ kind: 'workspaces.get', queryId: 'q1' });
  });

  it('配对状态落盘只有密钥与 id，且文件只给本人读写', async () => {
    const { device } = machines();
    await device.tick();
    device.createCode();
    const path = join(dirB, 'remote-pairing.json');
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    expect(stored.accountId).toBeTruthy();
    expect(stored.codes).toHaveLength(1);
    // 秘密只在待用期间存在，且只在这个文件里（不是明文码本身）。
    expect(typeof stored.codes[0].secret).toBe('string');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('配对码与机器 id 的编码是可逆的，格式错了会明说', () => {
    const secret = Buffer.alloc(32, 7);
    const code = encodePairingCode('machine-home', secret);
    expect(decodePairingCode(code)).toEqual({ deviceId: 'machine-home', secret });
    expect(PAIRING_PROTOCOL).toBeGreaterThan(0);
    expect(() => decodePairingCode('123456')).toThrow(/格式/);
    expect(() => decodePairingCode(encodePairingCode('machine-home', Buffer.alloc(4)))).toThrow(/太短/);
  });

  it('没有待用配对码时不必每次心跳都去枚举通道', async () => {
    const keys = space();
    const base = createRemoteClient({ serverUrl: harness.baseUrl, token: keys.token });
    let scans = 0;
    const device = createRemotePairing({
      dataDirectory: dirB,
      accountId: keys.accountId,
      serverUrl: harness.baseUrl,
      machineId: 'machine-home',
      name: '家里的 Mac',
      client: {
        ...base,
        listChannels: async (deviceId: string) => {
          scans += 1;
          return base.listChannels(deviceId);
        },
      },
    });

    await device.tick({ scanIntervalMs: 0 });
    expect(scans).toBe(1);
    await device.tick({ scanIntervalMs: 1_000 });
    await device.tick({ scanIntervalMs: 1_000 });
    expect(scans).toBe(1);

    // 有人在等配对（有待用码）时立刻扫，不再节流。
    device.createCode();
    await device.tick({ scanIntervalMs: 1_000 });
    expect(scans).toBe(2);
  });

  it('码属于另一台电脑时，A 直接拒绝而不是连上去瞎等', async () => {
    const { device, controller } = machines();
    await device.tick();
    const { code } = device.createCode();
    const result = await controller.pair('machine-other', code, { timeoutMs: 300 });
    expect(result).toMatchObject({ ok: false });
    expect(String((result as { error?: string }).error)).toMatch(/另一台电脑/);
    expect(controller.devices()).toEqual([]);
  });
});
