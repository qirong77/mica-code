import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRemoteRelay } from './remote.js';
import {
  createRemoteClient,
  createRemoteInbox,
  deriveSpaceKeys,
  sealRemoteFrame,
  type RemotePayload,
} from '@packages/mica-sync/index.js';
import { createSyncServer } from './server.js';

/**
 * 中转的端到端测试：两个客户端 + 真实的 HTTP 服务。
 *
 * 这里要钉住的不是「能跑」，而是五条边界：
 * 1. 中继只投递，不问内容；落盘的字节里不该出现明文，设备元数据里也不该有目录列表。
 * 2. 长轮询有消息就立刻回，没消息才挂住。
 * 3. 通道的身份是 `(设备, 控制端)`：一对机器一条，多个控制端互不顶掉、互不串线。
 * 4. 缺 `controllerId` 的调用是 400，不存在「一条谁都能挤进来的通道」。
 * 5. 两个已获授权的账号互相看不见。
 */

type Harness = {
  baseUrl: string;
  dataDirectory: string;
  close: () => Promise<void>;
};

async function startServer(): Promise<Harness> {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'mica-remote-'));
  writeFileSync(join(dataDirectory, 'authorized-accounts'), `${keys().accountId}\n${keys('another-passphrase-here').accountId}\n`);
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

function keys(passphrase = 'remote-test-passphrase') {
  return deriveSpaceKeys(passphrase, 'default');
}

/** 递归读一遍服务端写下的所有文件：用来断言「明文没落盘」。 */
function readAllFiles(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...readAllFiles(path));
    else out.push(readFileSync(path, 'utf8'));
  }
  return out;
}

describe('remote relay', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await startServer();
  });

  afterEach(async () => {
    await harness.close();
    rmSync(harness.dataDirectory, { recursive: true, force: true });
  });

  it('设备登记只有身份与在线状态：没有目录列表', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const control = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });

    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });

    // 老客户端可能还在 body 里带 workspaces：服务端按当前字段处理，多出来的一律不存。
    const response = await fetch(`${harness.baseUrl}/v1/remote/devices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mica-sync-token': spaceKeys.token },
      body: JSON.stringify({
        machineId: 'machine-home',
        name: '家里的 Mac',
        platform: 'darwin-arm64',
        workspaces: ['/Users/home/secret-project'],
      }),
    });
    expect(response.ok).toBe(true);
    expect(await response.text()).not.toContain('/Users/home/secret-project');

    const devices = await control.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ deviceId: 'machine-home', name: '家里的 Mac', online: true });
    expect(devices[0]).not.toHaveProperty('workspaces');
    expect(readAllFiles(harness.dataDirectory).join('\n')).not.toContain('secret-project');
  });

  it('一端投递、另一端长轮询立刻读到，且内容只有密文', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const control = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const secret = '把 release 分支的改动整理成提交说明';

    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    const opened = await control.openChannel('machine-home', 'controller', 'machine-office', 'machine-office');
    const attached = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-office');
    expect(attached.channelId).toBe(opened.channelId);
    expect(attached.controllerMachineId).toBe('machine-office');

    // 设备先挂上长轮询，再让控制端说话：这就是「有消息立刻回」的那条路径。
    const started = Date.now();
    const waiting = device.pollFrames(opened.channelId, { since: 0, role: 'device', waitMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await control.sendFrame(
      opened.channelId,
      sealRemoteFrame(spaceKeys, opened.channelId, {
        seq: 1,
        from: 'controller',
        payload: {
          kind: 'turn.start',
          conversationId: 'c1',
          cwd: '/Users/home/work',
          syncId: 's1',
          requestId: 'r1',
          number: 1,
          text: secret,
        },
      }),
    );
    const delivered = await waiting;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(delivered.frames).toHaveLength(1);
    expect(delivered.peerOnline).toBe(true);

    const inbox = createRemoteInbox(spaceKeys, opened.channelId);
    const incoming = inbox.read(delivered.frames);
    expect(incoming).toHaveLength(1);
    expect((incoming[0]!.payload as RemotePayload).kind).toBe('turn.start');
    expect(JSON.stringify(incoming[0]!.payload)).toContain(secret);

    // 中继那侧的字节：密文、没有明文。
    const wire = JSON.stringify(delivered.frames);
    expect(wire).not.toContain(secret);
    expect(wire).toContain('ciphertext');
    expect(readAllFiles(harness.dataDirectory).join('\n')).not.toContain(secret);
  });

  it('没有新帧时挂住到超时，返回空数组而不是报错', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    const opened = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-office');
    const started = Date.now();
    const result = await device.pollFrames(opened.channelId, { since: 0, role: 'device', waitMs: 300 });
    const elapsed = Date.now() - started;
    expect(result.frames).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('缺 controllerId 的旧调用直接 400，不会冒出一条谁都能用的通道', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });

    // 绕过客户端（它的签名不让省）直接打 HTTP：这是旧客户端的形状。
    const response = await fetch(`${harness.baseUrl}/v1/remote/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mica-sync-token': spaceKeys.token },
      body: JSON.stringify({ deviceId: 'machine-home', role: 'controller', machineId: 'machine-office' }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'missing controllerId' });
    expect(await device.listChannels('machine-home')).toEqual([]);
  });

  it('自己是谁写错了就 400：通道身份必须和 machineId 一致', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });

    const asController = await fetch(`${harness.baseUrl}/v1/remote/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mica-sync-token': spaceKeys.token },
      body: JSON.stringify({
        deviceId: 'machine-home',
        role: 'controller',
        machineId: 'machine-office',
        controllerId: 'machine-someone-else',
      }),
    });
    expect(asController.status).toBe(400);

    const asDevice = await fetch(`${harness.baseUrl}/v1/remote/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mica-sync-token': spaceKeys.token },
      body: JSON.stringify({
        deviceId: 'machine-home',
        role: 'device',
        machineId: 'machine-not-me',
        controllerId: 'machine-office',
      }),
    });
    expect(asDevice.status).toBe(400);
  });

  it('另一个已获授权的账号看不到别人的设备，也开不了通道', async () => {
    const home = keys();
    const stranger = deriveSpaceKeys('another-passphrase-here', 'default');
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: home.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });

    const intruder = createRemoteClient({ serverUrl: harness.baseUrl, token: stranger.token });
    expect(await intruder.listDevices()).toEqual([]);
    await expect(
      intruder.openChannel('machine-home', 'controller', 'machine-x', 'machine-x'),
    ).rejects.toMatchObject({ status: 404 });
    await expect(intruder.listChannels('machine-home')).rejects.toMatchObject({ status: 404 });
  });

  it('超过上限的帧被拒绝，而不是先收下再炸', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    const opened = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-office');
    await expect(
      device.sendFrame(opened.channelId, {
        seq: 1,
        from: 'controller',
        sealed: { algorithm: 'aes-256-gcm', iv: 'aXY=', tag: 'dGFn', ciphertext: 'A'.repeat(200_000) },
      }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it('通道被关闭后，挂着的读请求立刻返回而不是一直等', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    const opened = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-office');
    const waiting = device.pollFrames(opened.channelId, { since: 0, role: 'device', waitMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await device.closeChannel(opened.channelId);
    expect((await waiting).frames).toEqual([]);
  });

  it('DELETE 设备可重复，重连获得新通道且没有离线前的帧', async () => {
    const space = keys();
    const client = createRemoteClient({ serverUrl: harness.baseUrl, token: space.token });
    const device = { machineId: 'home', name: 'Home', platform: 'darwin' };
    await client.registerDevice(device);
    const open = () => client.openChannel('home', 'controller', 'office', 'office');
    const old = await open();
    await client.sendFrame(old.channelId, sealRemoteFrame(space, old.channelId, {
      seq: 1, from: 'controller', payload: { kind: 'workspaces.list', queryId: 'old', workspaces: [], sessions: [] },
    }));
    const url = `${harness.baseUrl}/v1/remote/devices/home`;
    const headers = { 'x-mica-sync-token': space.token };
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url, { method: 'DELETE', headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(await client.listDevices()).toEqual([]);
    expect((await fetch(`${url}/heartbeat`, { method: 'POST', headers })).status).toBe(404);
    await expect(open()).rejects.toMatchObject({ status: 404 });
    await client.registerDevice(device);
    const fresh = await open();
    expect(fresh.channelId).not.toBe(old.channelId);
    expect(fresh.cursor).toBe(0);
    const poll = { since: 0, role: 'device' as const, waitMs: 0 };
    expect((await client.pollFrames(fresh.channelId, poll)).frames).toEqual([]);
    await expect(client.pollFrames(old.channelId, poll)).rejects.toMatchObject({ status: 404 });
  });

  it('重启可续用通道，迟到的注销不能断开新实例，显式注销后重连获得空通道', async () => {
    const space = keys();
    const client = createRemoteClient({ serverUrl: harness.baseUrl, token: space.token });
    const device = { machineId: 'home', name: 'Home', platform: 'darwin' };
    const register = (registrationId: string) => client.registerDevice({ ...device, registrationId });
    const open = () => client.openChannel('home', 'controller', 'office', 'office');

    expect(await register('first')).not.toHaveProperty('registrationId');
    const first = await open();
    await client.sendFrame(first.channelId, sealRemoteFrame(space, first.channelId, {
      seq: 1, from: 'controller', payload: { kind: 'workspaces.list', queryId: 'old', workspaces: [], sessions: [] },
    }));
    await register('first');
    expect(await open()).toMatchObject({ channelId: first.channelId, cursor: 1 });

    await register('second');
    const second = await open();
    expect(second).toMatchObject({ channelId: first.channelId, cursor: 1 });

    await client.unregisterDevice('home', 'first');
    const wrong = createRemoteClient({ serverUrl: harness.baseUrl, token: keys('unauthorized-password').token });
    await expect(wrong.unregisterDevice('home', 'second')).rejects.toMatchObject({ status: 401 });
    const other = createRemoteClient({ serverUrl: harness.baseUrl, token: keys('another-passphrase-here').token });
    await other.unregisterDevice('home', 'second');
    const unqualified = await fetch(`${harness.baseUrl}/v1/remote/devices/home`, {
      method: 'DELETE', headers: { 'x-mica-sync-token': space.token },
    });
    expect(unqualified.status).toBe(200);
    await expect(client.registerDevice(device)).rejects.toMatchObject({ status: 409 });
    expect(await open()).toMatchObject({ channelId: second.channelId });
    expect((await client.listDevices())[0]).not.toHaveProperty('registrationId');
    await client.unregisterDevice('home', 'second');
    await client.unregisterDevice('home', 'second');
    expect(await client.listDevices()).toEqual([]);
    const poll = { since: 0, role: 'device' as const };
    await expect(client.pollFrames(second.channelId, poll)).rejects.toMatchObject({ status: 404 });
    await register('third');
    const fresh = await open();
    expect(fresh.channelId).not.toBe(second.channelId);
    expect((await client.pollFrames(fresh.channelId, poll)).frames).toEqual([]);
  });

  it('一对机器一条通道：两个控制端同时连着同一台设备，互不顶掉', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const first = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const second = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });

    const openedA = await first.openChannel('machine-home', 'controller', 'machine-a', 'machine-a');
    const openedB = await second.openChannel('machine-home', 'controller', 'machine-b', 'machine-b');
    expect(openedA.channelId).not.toBe(openedB.channelId);

    // 执行端按控制端逐个打开自己的那一侧：每条通道上都能读到「对面是谁」。
    const sideA = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-a');
    const sideB = await device.openChannel('machine-home', 'device', 'machine-home', 'machine-b');
    expect(sideA.channelId).toBe(openedA.channelId);
    expect(sideA.controllerMachineId).toBe('machine-a');
    expect(sideB.channelId).toBe(openedB.channelId);
    expect(sideB.controllerMachineId).toBe('machine-b');

    // 投给 A 的帧只能被 A 读到：通道之间不串线。
    await first.sendFrame(
      openedA.channelId,
      sealRemoteFrame(spaceKeys, openedA.channelId, {
        seq: 1,
        from: 'controller',
        payload: { kind: 'turn.abort', conversationId: 'c1', cwd: '/x', syncId: 's1', requestId: 'a-only' },
      }),
    );
    const readByDevice = await device.pollFrames(sideA.channelId, { since: 0, role: 'device', waitMs: 0 });
    expect(readByDevice.frames).toHaveLength(1);
    const readByOther = await device.pollFrames(sideB.channelId, { since: 0, role: 'device', waitMs: 0 });
    expect(readByOther.frames).toEqual([]);
  });

  it('执行端能枚举连过自己的通道，并知道每个通道是谁', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const first = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const second = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    await first.openChannel('machine-home', 'controller', 'machine-a', 'machine-a');
    await second.openChannel('machine-home', 'controller', 'machine-b', 'machine-b');

    const channels = await device.listChannels('machine-home');
    expect(channels.map((item) => item.controllerId).sort()).toEqual(['machine-a', 'machine-b']);
    expect(channels.every((item) => item.deviceId === 'machine-home')).toBe(true);

    await expect(device.listChannels('machine-nobody')).rejects.toMatchObject({ status: 404 });
    await expect(device.listChannels('')).rejects.toMatchObject({ status: 400 });
  });

  it('一方离开不锁死另一方：关掉 A 的通道，B 的长轮询照常工作', async () => {
    const spaceKeys = keys();
    const device = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const first = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    const second = createRemoteClient({ serverUrl: harness.baseUrl, token: spaceKeys.token });
    await device.registerDevice({ machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    const openedA = await first.openChannel('machine-home', 'controller', 'machine-a', 'machine-a');
    const openedB = await second.openChannel('machine-home', 'controller', 'machine-b', 'machine-b');

    const waitingB = second.pollFrames(openedB.channelId, { since: 0, role: 'controller', waitMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await first.closeChannel(openedA.channelId);
    await device.sendFrame(
      openedB.channelId,
      sealRemoteFrame(spaceKeys, openedB.channelId, {
        seq: 1,
        from: 'device',
        payload: { kind: 'workspaces.list', queryId: 'q1', workspaces: [], sessions: [] },
      }),
    );
    const delivered = await waitingB;
    expect(delivered.frames).toHaveLength(1);
    // A 走了以后，B 这条通道上的「对端」仍然是那台设备，不是「没人」。
    expect(delivered.peerOnline).toBe(true);
  });
});

describe('remote relay 的在线判定', () => {
  it('机器断开时唤醒它作为执行端或控制端的轮询，保留无关通道和其他账号', async () => {
    const relay = createRemoteRelay();
    for (const account of ['home', 'other']) {
      for (const machineId of ['a', 'b']) relay.registerDevice(account, { machineId, name: machineId, platform: '' });
    }
    const open = (account: string, deviceId: string, controllerId: string) =>
      relay.openChannel(account, { deviceId, controllerId, role: 'controller', machineId: controllerId }).channelId;
    const incoming = open('home', 'a', 'c');
    const outgoing = open('home', 'b', 'a');
    const unrelated = open('home', 'b', 'c');
    const otherAccount = open('other', 'b', 'a');
    const polls = [incoming, outgoing].map((channelId) =>
      relay.pollFrames('home', { channelId, role: 'device', since: 0, waitMs: 25_000 }));
    relay.unregisterDevice('home', 'a');
    for (const result of await Promise.all(polls)) expect(result).toMatchObject({ frames: [], peerOnline: false });
    expect(relay.listChannels('home', 'b').map((channel) => channel.channelId)).toEqual([unrelated]);
    expect(relay.listChannels('other', 'b').map((channel) => channel.channelId)).toEqual([otherAccount]);
    expect(relay.touchDevice('home', 'b')).toBe(true);
    expect(relay.touchDevice('other', 'a')).toBe(true);
  });

  it('回收过期通道时也会结束正在等待的轮询', async () => {
    let at = 0;
    const relay = createRemoteRelay({ now: () => at, channelTtlMs: 100 });
    relay.registerDevice('account', { machineId: 'home', name: 'Home', platform: '' });
    const { channelId } = relay.openChannel('account', { deviceId: 'home', machineId: 'office', controllerId: 'office', role: 'controller' });
    const waiting = relay.pollFrames('account', { channelId, role: 'device', since: 0, waitMs: 25_000 });
    at = 101;
    expect(relay.sweep()).toBe(1);
    expect(await waiting).toMatchObject({ frames: [], peerOnline: false });
  });

  it('心跳过期就离线，记录还在列表里；心跳回来又在线', () => {
    let at = 1_000;
    const relay = createRemoteRelay({ now: () => at, deviceOfflineMs: 1_000 });
    relay.registerDevice('account', { machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    expect(relay.listDevices('account')[0]).toMatchObject({ deviceId: 'machine-home', online: true });

    at += 1_500;
    expect(relay.listDevices('account')[0]).toMatchObject({ deviceId: 'machine-home', online: false });

    relay.touchDevice('account', 'machine-home');
    expect(relay.listDevices('account')[0]).toMatchObject({ online: true });
  });

  it('一台设备的通道数到顶时踢掉最久没动的那条，而不是让执行端枚举不动', () => {
    let at = 1_000;
    const relay = createRemoteRelay({ now: () => at, maxChannelsPerDevice: 2 });
    relay.registerDevice('account', { machineId: 'machine-home', name: '家里的 Mac', platform: 'darwin-arm64' });
    relay.openChannel('account', { deviceId: 'machine-home', role: 'controller', machineId: 'a', controllerId: 'a' });
    at += 10;
    relay.openChannel('account', { deviceId: 'machine-home', role: 'controller', machineId: 'b', controllerId: 'b' });
    at += 10;
    relay.openChannel('account', { deviceId: 'machine-home', role: 'controller', machineId: 'c', controllerId: 'c' });

    const channels = relay.listChannels('account', 'machine-home');
    expect(channels).toHaveLength(2);
    expect(channels.map((item) => item.controllerId).sort()).toEqual(['b', 'c']);
  });
});
