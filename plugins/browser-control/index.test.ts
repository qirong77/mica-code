import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import setup from './index.js';
import type { Skill } from '@packages/mica-skills/types.js';
import {
  extensionAssets,
  extensionFiles,
  extensionFingerprint,
  extensionVersion,
} from './cookie-sync/extensionSources.js';
import manifest from './plugin.json';

// 安装动作会往剪贴板写路径、在 Finder 里定位、打开 Chrome 的扩展页；测试里只留「被调用过」。
const install = vi.hoisted(() => ({
  prepareExtensionInstall: vi.fn(() => ({ copied: true, revealed: true, opened: true })),
}));
vi.mock('./cookie-sync/install.js', () => ({ prepareExtensionInstall: install.prepareExtensionInstall }));

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeContext(home: string, options: { tools?: boolean } = {}) {
  const handlers = new Map<string, () => Promise<{ message: string }>>();
  const toolRegistrations: Array<{ name: string; icon?: string; skill?: string }> = [];
  const tools: Array<{ execute: (input: Record<string, unknown>) => Promise<unknown> }> = [];
  const skills: Skill[] = [];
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
              registerOptions: { icon?: string; skill?: string },
            ) => {
              toolRegistrations.push({ name: tool.name, icon: registerOptions?.icon, skill: registerOptions?.skill });
              tools.push(tool);
              return { dispose: vi.fn() };
            },
          },
        }
      : {}),
    health: { report: vi.fn(), clear: vi.fn(), read: vi.fn() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    background: { register: vi.fn() },
    skills: {
      register: (skill: Skill) => {
        skills.push(skill);
        return { dispose: vi.fn(), skipped: [] };
      },
    },
    onDispose: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, handlers, toolRegistrations, tools, skills };
}

it('installs the embedded extension and prepares the Chrome extension directory', async () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-cookie-install-'));
  homes.push(home);
  const { ctx, handlers } = fakeContext(home);
  setup(ctx);
  const result = await handlers.get('install')!();
  const data = join(home, 'plugin-data', 'browser-control');
  const dir = join(data, 'extension');
  expect(result.message).toContain(dir);
  expect(result.message).toContain('chrome://extensions');
  // 装扩展不需要口令，也不再往插件目录里写任何凭据。
  expect(result.message).not.toMatch(/Bearer|连接口令/);
  expect(existsSync(join(data, 'token'))).toBe(false);
  expect(install.prepareExtensionInstall).toHaveBeenCalledWith(dir);
  expect(await handlers.get('install')!()).toEqual(result);
  for (const [name, content] of Object.entries(extensionFiles)) {
    expect(readFileSync(join(dir, name), 'utf8')).toBe(content);
  }
  for (const [name, base64] of Object.entries(extensionAssets)) {
    expect(readFileSync(join(dir, name)).toString('base64')).toBe(base64);
  }
  expect(manifest).not.toHaveProperty('desktop.panel');
});

it('refreshes the on-disk extension when the embedded build changes and keeps the previous update time otherwise', async () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-cookie-update-'));
  homes.push(home);
  const data = join(home, 'plugin-data', 'browser-control');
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
  writeFileSync(join(data, 'extension', 'popup.js'), 'stale');
  await new Promise((resolve) => setTimeout(resolve, 15));
  setup(fakeContext(home).ctx);
  expect(readFileSync(join(data, 'extension', 'popup.js'), 'utf8')).toBe(extensionFiles['popup.js']);
  expect(readMeta().updatedAt).toBeGreaterThan(first.updatedAt as number);
});

it('registers browser_control behind the packaged browser-control skill', () => {
  vi.stubEnv('MICA_BROWSER_URL', 'http://127.0.0.1:8787/remote/control');
  vi.stubEnv('MICA_BROWSER_OWNER', 'sess-1');
  const home = mkdtempSync(join(tmpdir(), 'mica-browser-control-'));
  homes.push(home);
  const { ctx, toolRegistrations, skills } = fakeContext(home, { tools: true });
  setup(ctx);
  // 工具跟着 skill 门控：本会话没加载过 browser-control 时它不进工具列表。
  expect(toolRegistrations).toEqual([{ name: 'browser_control', icon: '🌐', skill: 'browser-control' }]);
  // skill 落盘（`/` 补全插入的就是这个路径）再注册，与门控用的是同一个名字。
  expect(skills).toHaveLength(1);
  expect(skills[0]).toMatchObject({ name: 'browser-control', baseDir: join(home, 'browser-control') });
  expect(readFileSync(join(home, 'browser-control', 'SKILL.md'), 'utf8')).toContain('name: browser-control');
});

it('does not register the tool when the service address is missing', () => {
  vi.stubEnv('MICA_BROWSER_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-browser-control-off-'));
  homes.push(home);
  const { ctx, toolRegistrations, skills } = fakeContext(home, { tools: true });
  setup(ctx);
  // 没有服务就没有工具，也不必为一个用不上的工具发说明书。
  expect(toolRegistrations).toEqual([]);
  expect(skills).toEqual([]);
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
    const { ctx, tools } = fakeContext(home, { tools: true });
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

it('ships the browser-control skill the tool is gated behind', () => {
  // 正文随包（`skill/SKILL.md`）内嵌、装配时落盘——不是清单 `skills`：官方插件编进单二进制
  // 之后没有插件目录，那条路读不到正文。名字必须与门控名一致，否则工具永远出不来。
  expect(manifest.assets).toContain('skill/SKILL.md');
  expect(readFileSync(new URL('./skill/SKILL.md', import.meta.url), 'utf8')).toContain('name: browser-control');
});
