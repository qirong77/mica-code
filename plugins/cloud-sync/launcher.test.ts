import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ensureMachineIdentity } from '@packages/mica-config/index.js';
import type { PluginBackgroundTask } from '@packages/mica-plugin/PluginBackground.js';
import { createPluginDataApi } from '@packages/mica-plugin/PluginData.js';
import { parsePluginManifest } from '@packages/mica-plugin/PluginManifest.js';
import { createPluginSettingsStore } from '@packages/mica-plugin/PluginSettings.js';
import { deriveSpaceKeys, emptyState } from '@packages/mica-sync/index.js';
import setup from './index.js';
import createLauncher from './launcher.js';
import manifest from './plugin.json';
import { readSyncState } from './sync-checkpoints.js';
import * as remote from './remote-workspaces.js';

it('syncs and connects the workspace as soon as credentials are saved, and stops when they are cleared', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-combined-'));
  vi.stubEnv('MICA_HOME', home);
  const base = 'https://relay.test/custom/api';
  const password = 'combined-test-password';
  const keys = deriveSpaceKeys(password, 'default');
  const machineId = ensureMachineIdentity().id;
  const dataDirectory = join(home, 'plugin-data', manifest.id);
  const parsed = parsePluginManifest(manifest);
  if (!parsed.ok) throw new Error(parsed.error);
  const settings = createPluginSettingsStore(manifest.id, parsed.manifest.settings, { configDir: home });
  const data = createPluginDataApi(home, manifest.id);
  // 这个插件没有动作：凭据在设置里，后端只留一条启动日志。
  expect(parsed.manifest.actions).toEqual([]);
  setup({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  mkdirSync(dataDirectory, { recursive: true });
  mkdirSync(join(home, 'plugin-settings'), { recursive: true });
  // Both previous plugins existed, with a live workspace on another server. Neither is read any more.
  const retired = 'remote-workspace';
  writeFileSync(join(home, 'plugin-settings', `${retired}.json`), JSON.stringify({ serverUrl: 'https://old.test', accessKey: 'older-password', remoteWorkspaces: '/old/share' }));
  createPluginDataApi(home, retired).write({ serverUrl: 'https://old.test', accountId: keys.accountId, requestId: 'old' });
  // A stale connection record from the old shape must not make anything connect on its own.
  data.write({ version: 1, requestId: 'copied', accountId: keys.accountId, serverUrl: base, machineId: 'other-machine' });
  writeFileSync(settings.path!, JSON.stringify({ syncEnabled: 'true' }));
  const stateFile = join(dataDirectory, 'sealed-v3-state.json');
  writeFileSync(stateFile, JSON.stringify({ ...emptyState({ machineId, serverUrl: base, spaceId: 'default' }), accountId: keys.accountId, cursor: 17 }));

  const tasks = new Map<string, PluginBackgroundTask>();
  const launcher = createLauncher({
    pluginId: manifest.id,
    // 旧设置文件里可能还留着 remoteWorkspaces：执行端不再读它。
    settings: { ...settings, get: () => ({ ...settings.get(), remoteWorkspaces: '/explicit/project' }) },
    dataDirectory, readData: data.read, writeData: data.write,
    health: { read: vi.fn(), report: vi.fn(), clear: vi.fn() },
    background: { register(task: PluginBackgroundTask) {
      tasks.set(task.id, task);
      return { dispose: () => tasks.delete(task.id) };
    } },
  });
  const tick = (id: string) => tasks.get(id)!.run({ signal: new AbortController().signal, tick: 1 });
  const calls: string[] = [];
  const cursors: number[] = [];
  const workspaceService = vi.spyOn(remote, 'createRemoteWorkspaces');
  let blockChanges = false;
  let pendingSignal: AbortSignal | null = null;
  let mode = 'combined';
  let noChanges = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url.startsWith(`${base}/`)).toBe(true);
    const path = url.slice(base.length).split('?')[0];
    calls.push(`${init.method || 'GET'} ${path}`);
    const token = new Headers(init.headers).get('x-mica-sync-token');
    if (path === '/health') {
      expect(token).toBeNull();
      return Response.json({ ok: true, service: mode, auth: 'password', fileSync: 'sealed-v3' });
    }
    expect(token).toBe(keys.token);
    if (path === '/v3/changes') {
      const since = Number(new URL(url).searchParams.get('since'));
      cursors.push(since);
      if (blockChanges) {
        pendingSignal = init.signal!;
        await new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
      }
      if (noChanges) return Response.json({ entries: [], nextCursor: since, hasMore: false });
      const cursor = since + 1;
      return Response.json({ entries: [{ cursor, key: 'images/removed.png', kind: 'asset', deleted: true,
        machineId: 'other-machine', version: cursor, hash: '', updatedAt: '2026-06-01T00:00:00Z' }], nextCursor: cursor, hasMore: false });
    }
    if (path === '/v1/status') return Response.json({ ok: true });
    if (path === '/v3/status') return Response.json({ ok: true, fileSync: 'sealed-v3' });
    if (path === '/v3/handshake') return Response.json({ ok: true });
    if (path === `/v1/remote/devices/${machineId}` && init.method === 'DELETE') return Response.json({ ok: true });
    if (path === '/v1/remote/devices') {
      if (init.method === 'POST') return Response.json({ device: { deviceId: machineId } });
      return Response.json({ devices: [] });
    }
    if (path === '/v1/remote/channels') return Response.json({ channels: [] });
    throw new Error(`Unexpected ${path}`);
  });
  try {
    expect(settings.get()).toMatchObject({ syncEnabled: 'true' });
    expect(Object.keys(settings.get())).toEqual(['serverUrl', 'password', 'machineName', 'syncEnabled']);
    expect(tasks.get('sync')?.immediate).toBe(true);
    // 没有凭据：不连接、不同步，状态行说清下一步。
    await tick('remote');
    expect(calls).toEqual([]);
    expect((await launcher.request('remoteDevices')).error).toContain('自动连接');
    await tick('sync');
    expect(calls).toEqual([]);
    expect(data.documents.read('status').value).toMatchObject({
      syncState: { text: '待配置服务器地址和密码', tone: 'warn' },
    });
    expect(workspaceService).not.toHaveBeenCalled();

    // 保存地址和密码：同步与工作区都自动开始，没有「连接」这一步。
    settings.set({ serverUrl: `${base}/`, password });
    await tick('sync');
    expect(cursors).toEqual([17]);
    expect(data.documents.read('status').value).toMatchObject({
      syncState: '等待同步',
      lastSyncResult: { text: '同步完成 · 无变化', tone: 'ok' },
      lastSyncAt: expect.any(String),
    });

    noChanges = true;
    const prior = calls.length;
    await tick('sync');
    expect(calls.slice(prior)).toEqual(['GET /v3/changes']);
    noChanges = false;

    // 服务端不是 combined：注册时说清原因，不留下已连接的状态。
    mode = 'workspace';
    expect((await launcher.request('remoteDevices')).error).toContain('combined');
    expect((await launcher.request('syncNow')).report.outcome).toBe('error');
    mode = 'combined';

    expect(await launcher.request('remoteDevices')).toMatchObject({ devices: [], error: '' });
    expect(calls).toContain('POST /v1/remote/devices');
    const connected: { workspaces(): string[] } = workspaceService.mock.calls[0]![0];
    // 不再读设置里的共享目录：这个 home 里没有会话，所以没有项目可公布。
    expect(connected.workspaces()).toEqual([]);
    await tick('remote');
    expect(data.read().value).toMatchObject({ connectionState: '已连接' });

    blockChanges = true;
    const pending = launcher.request('syncNow');
    await setImmediate();
    expect(pendingSignal).not.toBeNull();
    expect(data.documents.read('status').value).toMatchObject({
      syncState: { text: '正在检查同步变化', expiresAt: expect.any(Number) },
    });
    settings.set({ syncEnabled: 'false' });
    await tick('connection');
    expect(pendingSignal!.aborted).toBe(true);
    expect(data.documents.read('status').value).toMatchObject({
      syncState: { text: '已暂停', tone: 'warn' },
      lastSyncResult: { text: '同步失败', tone: 'error' },
      lastSyncAt: expect.any(String),
    });
    expect((await pending).report.outcome).toBe('idle');
    expect(readSyncState(stateFile).cursor).toBe(18);
    const count = calls.length;
    await tick('sync');
    expect((await launcher.request('syncNow')).report.outcome).toBe('idle');
    expect(calls).toHaveLength(count);
    expect((await launcher.request('remoteDevices')).error).toBe('');
    expect(calls).not.toContain(`DELETE /v1/remote/devices/${machineId}`);

    // 清掉密码就是断开：工作区注销，文件同步也停下。
    settings.set({ password: '' });
    await tick('connection');
    await setImmediate();
    expect((await launcher.request('remoteDevices')).error).toContain('自动连接');
    expect(calls).toContain(`DELETE /v1/remote/devices/${machineId}`);
    expect(data.read().value).not.toHaveProperty('accountId');
    settings.set({ syncEnabled: 'true', password });
    blockChanges = false;
    await tick('remote');
    await tick('sync');
    expect(cursors).toEqual([17, 18, 18, 18]);
    expect(readSyncState(stateFile).cursor).toBe(19);
    expect(calls.filter((call) => call === 'POST /v1/remote/devices')).toHaveLength(2);

    // A copied sync cursor from another account must start from zero.
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    writeFileSync(stateFile, JSON.stringify({ ...saved, accountId: 'other-account' }));
    await tick('sync');
    expect(cursors.at(-1)).toBe(0);

    await launcher.request('remoteDevices');
    blockChanges = true;
    const last = launcher.request('syncNow');
    await setImmediate();
    await launcher.dispose();
    expect((await last).report.outcome).toBe('idle');
    expect(calls.filter((call) => call === `DELETE /v1/remote/devices/${machineId}`)).toHaveLength(2);
    expect(tasks.size).toBe(0);
    await expect(launcher.request('remoteDevices')).rejects.toThrow('停用');
  } finally {
    await launcher.dispose();
    workspaceService.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
