import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import setup, { BROWSER_PROMPT } from './index.js';
import {
  extensionAssets,
  extensionFiles,
  extensionFingerprint,
  extensionVersion,
} from './cookie-sync/extensionSources.js';
import manifest from './plugin.json';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeContext(home: string, options: { tools?: boolean; prompt?: boolean } = {}) {
  const handlers = new Map<string, () => Promise<{ message: string }>>();
  const toolRegistrations: Array<{ name: string; icon?: string }> = [];
  const tools: Array<{ execute: (input: Record<string, unknown>) => Promise<unknown> }> = [];
  const promptSections: Array<{ id: string; label?: string; render: () => string }> = [];
  const ctx = {
    pluginId: 'browser-control',
    paths: { config: home },
    actions: {
      register: (key: string, action: () => Promise<{ message: string }>) => {
        handlers.set(key, action);
        return { dispose: vi.fn() };
      },
    },
    ...(options.tools
      ? {
          tools: {
            register: (
              tool: { name: string; execute: (input: Record<string, unknown>) => Promise<unknown> },
              registerOptions: { icon?: string },
            ) => {
              toolRegistrations.push({ name: tool.name, icon: registerOptions?.icon });
              tools.push(tool);
              return { dispose: vi.fn() };
            },
          },
        }
      : {}),
    ...(options.prompt
      ? {
          prompt: {
            section: (section: { id: string; label?: string; render: () => string }) => {
              promptSections.push(section);
              return { dispose: vi.fn() };
            },
          },
        }
      : {}),
    health: { report: vi.fn(), clear: vi.fn(), read: vi.fn() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    background: { register: vi.fn() },
    onDispose: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, handlers, toolRegistrations, tools, promptSections };
}

it('installs the embedded extension and keeps one private token across actions', async () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-cookie-install-'));
  homes.push(home);
  const { ctx, handlers } = fakeContext(home);
  setup(ctx);
  const result = await handlers.get('connection')!();
  const data = join(home, 'plugin-data', 'browser-cookie-sync');
  const token = readFileSync(join(data, 'token'), 'utf8');
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(result.message).toContain(token);
  expect(result.message).toContain(join(data, 'extension-v2'));
  expect(await handlers.get('connection')!()).toEqual(result);
  for (const [name, content] of Object.entries(extensionFiles)) {
    expect(readFileSync(join(data, 'extension-v2', name), 'utf8')).toBe(content);
  }
  for (const [name, base64] of Object.entries(extensionAssets)) {
    expect(readFileSync(join(data, 'extension-v2', name)).toString('base64')).toBe(base64);
  }
  expect(manifest).not.toHaveProperty('desktop.panel');
});

it('refreshes the on-disk extension when the embedded build changes and keeps the previous update time otherwise', async () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-cookie-update-'));
  homes.push(home);
  const data = join(home, 'plugin-data', 'browser-cookie-sync');
  const metaFile = join(data, 'extension-meta.json');
  const readMeta = () => JSON.parse(readFileSync(metaFile, 'utf8')) as Record<string, unknown>;

  setup(fakeContext(home).ctx);
  const first = readMeta();
  expect(first).toMatchObject({ version: extensionVersion, fingerprint: extensionFingerprint });
  expect(typeof first.updatedAt).toBe('number');

  // 内容没变：再次加载插件不该推进「上次更新」，否则时间戳会变成每次启动的时间。
  await new Promise((resolve) => setTimeout(resolve, 15));
  setup(fakeContext(home).ctx);
  expect(readMeta().updatedAt).toBe(first.updatedAt);

  // 文件被改动（或旧版本残留）：重写回内嵌的那份，并推进更新时间。
  writeFileSync(join(data, 'extension-v2', 'popup.js'), 'stale');
  await new Promise((resolve) => setTimeout(resolve, 15));
  setup(fakeContext(home).ctx);
  expect(readFileSync(join(data, 'extension-v2', 'popup.js'), 'utf8')).toBe(extensionFiles['popup.js']);
  expect(readMeta().updatedAt).toBeGreaterThan(first.updatedAt as number);
});

it('registers browser_control and its prompt when the desktop service address exists', () => {
  vi.stubEnv('MICA_BROWSER_URL', 'http://127.0.0.1:8787/remote/control');
  vi.stubEnv('MICA_BROWSER_OWNER', 'sess-1');
  const home = mkdtempSync(join(tmpdir(), 'mica-browser-control-'));
  homes.push(home);
  const { ctx, toolRegistrations, promptSections } = fakeContext(home, { tools: true, prompt: true });
  setup(ctx);
  expect(toolRegistrations).toEqual([{ name: 'browser_control', icon: '🌐' }]);
  const section = promptSections.find((entry) => entry.id === 'usage');
  expect(section?.render()).toBe(BROWSER_PROMPT);
  expect(BROWSER_PROMPT).toContain('browser_control');
  expect(BROWSER_PROMPT).toContain('Chrome DevTools');
});

it('does not register the tool when the service address is missing', () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-browser-control-off-'));
  homes.push(home);
  const { ctx, toolRegistrations, promptSections } = fakeContext(home, { tools: true, prompt: true });
  setup(ctx);
  expect(toolRegistrations).toEqual([]);
  expect(promptSections).toEqual([]);
});

it('drives the documented HTTP service with the session owner header', async () => {
  const requests: Array<{ url?: string; owner?: string }> = [];
  const server = createServer((req, res) => {
    requests.push({
      url: req.url,
      owner: typeof req.headers['x-mica-owner'] === 'string' ? req.headers['x-mica-owner'] : undefined,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/remote/control/browser/docs') {
      res.end(
        JSON.stringify({
          endpoints: [
            {
              id: 'listBrowsers',
              method: 'GET',
              path: '/browser/browsers',
              summary: '列窗口',
              params: [],
            },
          ],
          guide: '先读文档',
        }),
      );
      return;
    }
    res.end(JSON.stringify({ ok: true, browsers: [{ id: 'brw-1' }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  vi.stubEnv('MICA_BROWSER_URL', `http://127.0.0.1:${port}/remote/control`);
  vi.stubEnv('MICA_BROWSER_OWNER', 'sess-1');
  const home = mkdtempSync(join(tmpdir(), 'mica-browser-control-http-'));
  homes.push(home);
  try {
    const { ctx, tools } = fakeContext(home, { tools: true, prompt: true });
    setup(ctx);
    const result = await tools[0]!.execute({ action: 'listBrowsers' });
    expect(JSON.parse(String(result))).toMatchObject({ ok: true, browsers: [{ id: 'brw-1' }] });
    expect(requests).toEqual([
      { url: '/remote/control/browser/docs', owner: undefined },
      { url: '/remote/control/browser/browsers', owner: 'sess-1' },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('keeps embedded assets in sync with the distributable extension', () => {
  for (const [name, content] of Object.entries(extensionFiles)) {
    expect(readFileSync(new URL(`./cookie-sync/extension/${name}`, import.meta.url), 'utf8')).toBe(content);
  }
  for (const [name, base64] of Object.entries(extensionAssets)) {
    expect(readFileSync(new URL(`./cookie-sync/extension/${name}`, import.meta.url)).toString('base64')).toBe(base64);
  }
});
