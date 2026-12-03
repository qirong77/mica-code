import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpConfigWebClient } from '../../web/src/http-client.js';
import { httpRoutes, matchHttpAction } from '../httpRoutes.js';

const id = '20260801-http';
const home = mkdtempSync(join(tmpdir(), 'mica-config-http-'));
let handle: typeof import('./server.js').handleConfigApi;

beforeAll(async () => {
  vi.stubEnv('MICA_HOME', home);
  vi.resetModules();
  handle = (await import('./server.js')).handleConfigApi;
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const time = '2026-08-01T00:00:00.000Z';
  writeFileSync(
    join(home, 'sessions', `${id}.json`),
    JSON.stringify({
      version: 1,
      id,
      title: 'HTTP session',
      createdAt: time,
      updatedAt: time,
      cwd: home,
      turnState: 'completed',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_responses',
        model: 'test',
        effort: 'high',
        role: 'default',
        systemPrompt: 'system',
        conversationMessages: [],
        usageHistory: [],
        messages: ['one', 'two', 'three'].map((content, timestamp) => ({ role: 'user', content, timestamp })),
      },
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function request(path: string, options?: RequestInit) {
  return handle(new Request(new URL(path, 'http://localhost'), options));
}

describe('config HTTP actions', () => {
  it('resolves every registered method and view and preserves HTTP error statuses', async () => {
    for (const [name, route] of Object.entries(httpRoutes)) {
      expect(matchHttpAction(route.path, route.method, route.view)).toBe(name);
    }
    expect((await request('/api/details/unknown')).status).toBe(404);
    expect((await request('/api/provider-test')).status).toBe(405);
    expect((await request('/api/details/session?id=missing')).status).toBe(404);
    expect((await request('/api/files/config', { method: 'PUT', body: '{}' })).status).toBe(400);
    expect(await (await request(`/api/details/session?id=${id}&view=unknown`)).json()).toMatchObject({ id });
  });

  it('reads the requested end of the conversation through the browser client and the real action', async () => {
    vi.stubGlobal('fetch', request);
    const client = createHttpConfigWebClient();
    const first = await client.readSessionConversationPage(id, 0, 2);
    const last = await client.readSessionConversationPage(id, 0, 2, true);
    expect(first.items.map((item) => item.content)).toEqual(['system', 'one']);
    expect(last.items.map((item) => item.content)).toEqual(['two', 'three']);
    expect(await client.readSessionItem(id, 3)).toEqual(last.items[0]);
  });

  it('creates, edits and deletes a role through its existing HTTP resource', async () => {
    vi.stubGlobal('fetch', request);
    const client = createHttpConfigWebClient();
    const role = '审阅';
    expect((await client.createRole(role)).roles).toContainEqual(expect.objectContaining({ name: role, content: '' }));
    expect((await client.writeRole(role, 'Updated')).roles.at(-1)?.content).toBe('Updated');
    expect((await client.deleteRole(role)).roles.map(({ name }) => name)).toEqual(['default']);
  });
});

describe('settings-backed config HTTP actions', () => {
  const original = {
    providers: [{ id: 'test', api_base: 'https://example.test/v1', protocol: 'openai_responses', models: ['test'] }],
    extra: 'from settings',
  };
  let service: ReturnType<typeof import('@packages/mica-config/settingsTestFixture.js').fakeSettings>;

  beforeEach(async () => {
    // Import after the suite resets modules so the action and fixture share one transport.
    const { fakeSettings } = await import('@packages/mica-config/settingsTestFixture.js');
    service = fakeSettings();
    service.rows.set('config', { revision: 1, value: original });
    await (await import('@packages/mica-config/configStore.js')).reloadConfig();
  });

  function putConfig(content: string) {
    return request(httpRoutes.writeConfigFile.path, { method: 'PUT', body: JSON.stringify({ content }) });
  }

  it('reads the persisted document as formatted JSON at settings://config', async () => {
    const response = await request(httpRoutes.readConfigFile.path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: 'settings://config', content: `${JSON.stringify(original, null, 2)}\n` });
  });

  it('does not send a PUT to settings when validation fails', async () => {
    service.transport.mockClear();
    expect((await putConfig('{"providers":[]}')).status).toBe(400);
    expect(service.transport).not.toHaveBeenCalled();
    expect(service.rows.get('config')).toEqual({ revision: 1, value: original });
  });

  it('returns 409 without overwriting external changes, and reload allows a new save', async () => {
    const newer = { ...original, extra: 'another editor' };
    service.rows.set('config', { revision: 2, value: newer });
    const response = await putConfig(JSON.stringify({ ...original, extra: 'stale edit' }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: '配置已在别处被修改，请刷新后再保存' });
    expect(service.rows.get('config')).toEqual({ revision: 2, value: newer });

    const current = await (await request(httpRoutes.readConfigFile.path)).json();
    expect(JSON.parse(current.content)).toEqual(newer);
    const edited = { ...newer, extra: 'new edit' };
    expect((await putConfig(JSON.stringify(edited))).status).toBe(200);
    expect(service.rows.get('config')).toEqual({ revision: 3, value: edited });
  });

  it('saves MCP definitions in the same config document without expanding placeholders', async () => {
    const { micaMcp } = await import('@packages/mica-mcp/index.js');
    const init = vi.spyOn(micaMcp, 'init').mockResolvedValue(undefined);
    const mcpServers = { example: { url: 'http://localhost:${TEST_MCP_PORT:-1234}/mcp' } };
    try {
      const response = await request(httpRoutes.writeMcpServers.path, {
        method: 'PUT', body: JSON.stringify({ content: JSON.stringify(mcpServers) }),
      });
      expect(response.status).toBe(200);
      const details = await (await request(httpRoutes.readMcpDetails.path)).json();
      expect(details.path).toBe('settings://config#mcpServers');
      expect(JSON.parse(details.content)).toEqual(mcpServers);
      expect(service.rows.get('config')).toEqual({ revision: 2, value: { ...original, mcpServers } });
      const config = await (await request(httpRoutes.readConfigFile.path)).json();
      expect(JSON.parse(config.content).mcpServers).toEqual(mcpServers);
    } finally {
      init.mockRestore();
    }
  });
});
