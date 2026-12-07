import { micaWireJsonResponse, readMicaWireRequestJson } from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginActionHandler } from '@packages/mica-plugin/PluginActions.js';
import setup, { connectSessionService } from './index.js';

const homes: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(values: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'mica-server-plugin-'));
  homes.push(home);
  vi.stubEnv('MICA_HOME', home);
  // 插件现在会注册三个动作：connect 负责登记，machines / create-machine 给设置页的
  // 动态下拉用。按 key 收集，用例只关心 connect 这一个。
  const handlers = new Map<string, PluginActionHandler>();
  setup({
    settings: { get: () => values },
    actions: { register: (key, next) => {
      handlers.set(key, next);
      return { dispose() {} };
    } },
  });
  const connect = handlers.get('connect');
  if (!connect) throw new Error('connect action was not registered');
  expect([...handlers.keys()].sort()).toEqual(['connect', 'create-machine', 'machines']);
  return () => connect({ values: { serverUrl: 'https://draft.invalid', machineName: 'Unsaved' } });
}

describe('mica-server plugin', () => {
  it('does not connect when the server address is blank, preserving local mode', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(fixture({ serverUrl: '', machineName: 'Laptop' })()).resolves.toEqual({
      message: '未填写服务地址，保持本地模式。',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('registers the stable local machine id without an auth header', async () => {
    const requests: Request[] = [];
    vi.stubGlobal('fetch', async (input: URL | RequestInfo, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith('/v1/machines'))
        return micaWireJsonResponse({
          ok: true,
          data: { machines: [{ machineId: 'machine-id', machineName: 'Office Mac', runtimeUrl: 'http://127.0.0.1:8897' }] },
        });
      return micaWireJsonResponse({ ok: true, data: { machineId: (await readMicaWireRequestJson(requests[0]!.clone())).machineId, machineName: 'Office Mac' } });
    });
    const connect = fixture({
      serverUrl: 'http://127.0.0.1:9877',
      machineName: ' Office Mac ',
      runtimeUrl: ' http://127.0.0.1:8897 ',
    });
    expect(requests).toHaveLength(0);
    await expect(connect()).resolves.toEqual({
      message: '已连接会话服务，本机名称与运行地址登记成功。',
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe('http://127.0.0.1:9877/v1/machines/register');
    expect(requests[0]!.headers.has('authorization')).toBe(false);
    expect(requests[1]!.url).toBe('http://127.0.0.1:9877/v1/machines');
    const body = await readMicaWireRequestJson<{ machineId: string; machineName: string; runtimeUrl: string }>(requests[0]!);
    expect(body.machineId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.machineName).toBe('Office Mac');
    expect(body.runtimeUrl).toBe('http://127.0.0.1:8897');
  });

  it('can retry a server name conflict with corrected settings and the same local identity', async () => {
    const ids: string[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/v1/machines')) {
        return micaWireJsonResponse({
          ok: true,
          data: { machines: [{ machineId: ids[0], machineName: 'Travel Mac', runtimeUrl: 'http://127.0.0.1:8897' }] },
        });
      }
      const data = await readMicaWireRequestJson(new Request(url, init)) as { machineId: string; machineName: string };
      ids.push(data.machineId);
      return data.machineName === 'Office Mac' ? micaWireJsonResponse(
        { ok: false, error: { code: 'machine_name_conflict' } },
        { status: 409 },
      ) : micaWireJsonResponse({ ok: true, data });
    });
    const values = { serverUrl: 'https://sessions.example.test', machineName: 'Office Mac' };
    const connect = fixture(values);
    await expect(connect()).rejects.toThrow('already in use');
    values.machineName = 'Travel Mac';
    await expect(connect()).resolves.toMatchObject({ message: expect.any(String) });
    expect(ids).toEqual([expect.any(String), ids[0]]);
  });

  it('publishes connecting and connected state for the detail header', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-server-plugin-status-'));
    homes.push(home);
    vi.stubEnv('MICA_HOME', home);
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/v1/machines')) {
        return micaWireJsonResponse({
          ok: true,
          data: { machines: [{ machineId: 'machine-id', machineName: 'Office Mac' }] },
        });
      }
      const data = await readMicaWireRequestJson(new Request(url, init));
      return micaWireJsonResponse({ ok: true, data });
    });
    const statuses: unknown[] = [];
    const health: unknown[] = [];
    await connectSessionService({
      settings: {
        get: () => ({
          serverUrl: 'http://127.0.0.1:9877',
          machineName: 'Office Mac',
          runtimeUrl: 'http://127.0.0.1:8897',
        }),
      },
      data: {
        documents: {
          write: (_key: string, value: unknown) => {
            statuses.push(value);
            return { ok: true, version: 'v1' };
          },
        },
      } as never,
      health: {
        report: (value: unknown) => {
          health.push(value);
          return null;
        },
      } as never,
    });
    expect(statuses).toEqual([
      { connection: { text: '正在连接', tone: 'warn' } },
      { connection: { text: '已连接', tone: 'ok' } },
    ]);
    expect(health.at(-1)).toMatchObject({ issueKey: 'connection', level: 'ok', message: '已连接' });
  });
});
