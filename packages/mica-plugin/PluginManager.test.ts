import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { micaCommands } from '@packages/mica-commands/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import { HookRegistry } from './HookRegistry.js';
import type { PluginContext } from './PluginContext.js';
import { readPluginHealth, resolvePluginHealthPath, writePluginHealth } from './PluginHealth.js';
import { PluginManager, type PluginBaseContext } from './PluginManager.js';
import { parsePluginManifest } from './PluginManifest.js';
import { writePluginState } from './PluginState.js';
import type { PluginStatusFile } from './PluginStatus.js';
import { ServiceContainer } from './ServiceContainer.js';
import { PluginPromptSections } from './PluginPrompt.js';
import { PluginSessionMenuRegistry } from './PluginSessionMenu.js';
import { flushLogs } from '@packages/mica-diagnostics/index.js';
import { processIdentity } from '@packages/mica-diagnostics/identity.js';
import { micaSkills } from '@packages/mica-skills/index.js';

let configDir: string;
let managers: PluginManager[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'mica-plugin-manager-'));
  managers = [];
  vi.stubEnv('MICA_HOME', configDir);
  vi.stubEnv('MICA_LOG_DIR', join(configDir, 'logs'));
  vi.stubEnv('MICA_PLUGIN_LOG', '0');
});

afterEach(async () => {
  try {
    for (const manager of managers) await manager.disposeAll();
  } finally {
    flushLogs();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(configDir, { recursive: true, force: true });
  }
});

function createManager(): PluginManager {
  const manager = new PluginManager();
  managers.push(manager);
  return manager;
}

function context(): PluginBaseContext {
  return {
    paths: { home: configDir, config: configDir, plugins: join(configDir, 'plugins') },
    hooks: new HookRegistry(),
    commands: new micaCommands.CommandRegistry(),
    services: new ServiceContainer(),
    events: new micaRuntime.RuntimeEventBus(),
  };
}

function manifest(id: string, extra: Record<string, unknown> = {}) {
  const parsed = parsePluginManifest({ id, name: id, version: '1.0.0', ...extra });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.manifest;
}

function observeStatus(manager: PluginManager): () => PluginStatusFile {
  let readStatus: PluginContext['pluginStatus'];
  manager.register({
    id: 'observer',
    setup: (ctx) => {
      readStatus = ctx.pluginStatus;
    },
  });
  return () => {
    if (!readStatus) throw new Error('Host plugin status is unavailable');
    return readStatus();
  };
}

describe('PluginManager health ownership', () => {
  it('does not let a successful sibling handler, unrelated hook, or another host clear a hook fault', async () => {
    const manager = createManager();
    const host = context();
    let broken = true;
    const failures: unknown[] = [];
    host.hooks.on('plugin:observe', (event) => { failures.push(event); });
    manager.register({ id: 'hook-owner', version: '3.0.0', setup(ctx) {
      ctx.hooks.on('turn:after', () => { if (broken) throw new Error('owned hook fault'); });
      ctx.hooks.on('turn:after', () => undefined); // same hook; not a recovery of the failing handler
      ctx.hooks.on('turn:before', () => undefined);
      ctx.health.report({ issueKey: 'llm:degraded', level: 'warn', message: 'dependency fault' });
    } });
    await manager.setupAll(host);
    await host.hooks.emit('turn:after', {});
    await host.hooks.emit('turn:before', {});
    expect(readPluginHealth('hook-owner', { configDir, issueKey: 'hook:turn:after' })).toMatchObject({ level: 'error' });
    expect(failures[0]).toMatchObject({ schemaVersion: 2, pluginVersion: '3.0.0', ...processIdentity(), type: 'hook:failed' });
    const other = createManager();
    const otherHost = context();
    other.register({ id: 'hook-owner', version: '3.0.0', setup(ctx) { ctx.hooks.on('turn:after', () => undefined); } });
    await other.setupAll(otherHost);
    await otherHost.hooks.emit('turn:after', {});
    expect(readPluginHealth('hook-owner', { configDir, issueKey: 'hook:turn:after' })).not.toBeNull();
    broken = false;
    await host.hooks.emit('turn:after', {});
    expect(readPluginHealth('hook-owner', { configDir, issueKey: 'hook:turn:after' })).toBeNull();
    expect(readPluginHealth('hook-owner', { configDir, issueKey: 'llm:degraded' })).toMatchObject({ level: 'warn' });
  });

  it('recovers only the background task that actually succeeds again, leaving business/dependency faults intact', async () => {
    vi.useFakeTimers();
    const manager = createManager();
    const host = context();
    const observed: unknown[] = [];
    host.hooks.on('plugin:observe', (event) => { observed.push(event); });
    let broken = true;
    manager.register({ id: 'background-owner', version: '4.0.0', setup(ctx) {
      ctx.health.report({ issueKey: 'runtime', level: 'error', message: 'business not verified' });
      ctx.background!.register({ id: 'recovering', every: 1000, immediate: true, run() { if (broken) throw new Error('first tick'); } });
      ctx.background!.register({ id: 'still-broken', every: 1000, immediate: true, run() { throw new Error('other tick'); } });
    } });
    await manager.setupAll(host);
    await vi.advanceTimersByTimeAsync(0);
    expect(readPluginHealth('background-owner', { configDir, issueKey: 'background:recovering' })).toMatchObject({ level: 'warn' });
    expect(observed[0]).toMatchObject({ schemaVersion: 2, pluginVersion: '4.0.0', ...processIdentity(), type: 'background:failed' });
    broken = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(readPluginHealth('background-owner', { configDir, issueKey: 'background:recovering' })).toBeNull();
    expect(readPluginHealth('background-owner', { configDir, issueKey: 'background:still-broken' })).toMatchObject({ level: 'warn' });
    expect(readPluginHealth('background-owner', { configDir, issueKey: 'runtime' })).toMatchObject({ level: 'error' });
  });

  it('isolates skill registration failures and clears just that skill after a verified registration', async () => {
    const skill = { name: 'owned-skill', description: 'skill', content: 'body', baseDir: configDir };
    writeFileSync(join(configDir, 'SKILL.md'), '---\nname: owned-skill\n---\nbody');
    const blocker = micaSkills.registerRuntime('skill-owner', [skill]);
    try {
      const manager = createManager();
      manager.register({ id: 'skill-owner', version: '1.0.0', setup(ctx) {
        ctx.health.report({ issueKey: 'runtime', level: 'error', message: 'business fault' });
        ctx.skills.register(skill);
      } });
      await manager.setupAll(context());
      expect(readPluginHealth('skill-owner', { configDir, issueKey: 'skill:owned-skill' })).toMatchObject({ level: 'warn' });
      expect(readPluginHealth('skill-owner', { configDir, issueKey: 'runtime' })).toMatchObject({ level: 'error' });
      blocker.dispose();
      const next = createManager();
      next.register({ id: 'skill-owner', version: '1.0.0', setup(ctx) { ctx.skills.register(skill); } });
      await next.setupAll(context());
      expect(readPluginHealth('skill-owner', { configDir, issueKey: 'skill:owned-skill' })).toBeNull();
      expect(readPluginHealth('skill-owner', { configDir, issueKey: 'runtime' })).toMatchObject({ level: 'error' });
    } finally { blocker.dispose(); }
  });

  it('passes the registered plugin name into prompt inspection and removes it on disposal', async () => {
    const manager = createManager();
    const sections = new PluginPromptSections();
    manager.register({
      id: 'user.notes',
      name: 'Project Notes',
      setup(ctx) {
        ctx.prompt!.section({ id: 'context', label: '项目笔记', render: () => 'saved notes' });
      },
    });
    await manager.setupAll({ ...context(), promptSections: sections });
    expect(sections.inspect()[0]).toMatchObject({ label: '项目笔记', pluginName: 'Project Notes', pluginId: 'user.notes' });
    await manager.disposeAll();
    expect(sections.inspect()).toEqual([]);
  });

  it.each([false, true])('keeps setup failure out of runtime health (required=%s)', async (required) => {
    const manager = createManager();
    const error = new Error('setup exploded');
    manager.register({
      id: 'broken',
      version: '1.0.0',
      required,
      setup: () => {
        throw error;
      },
    });
    const setup = manager.setupAll(context());
    if (required) await expect(setup).rejects.toBe(error);
    else expect((await setup).failed).toEqual([{ pluginId: 'broken', error }]);
    expect(manager.setupReport().failed).toEqual([{ pluginId: 'broken', error }]);
    expect(existsSync(resolvePluginHealthPath('broken', configDir))).toBe(false);
  });

  it.each(['loaded', 'failed'])('preserves existing runtime faults after setup is %s', async (result) => {
    const health = writePluginHealth(
      'demo',
      { level: 'error', message: 'request failed' },
      { configDir, version: '1.0.0' },
    );
    const manager = createManager();
    manager.register({
      id: 'demo',
      version: '1.0.0',
      setup: () => {
        if (result === 'failed') throw new Error('setup failed on this host');
      },
    });
    await manager.setupAll(context());
    expect(readPluginHealth('demo', { configDir, version: '1.0.0' })).toEqual(health);
  });

  it('preserves a runtime fault reported during successful setup', async () => {
    const manager = createManager();
    manager.register({
      id: 'demo',
      version: '1.0.0',
      setup: (ctx) => {
        ctx.health.report({ level: 'error', message: 'service unavailable' });
      },
    });
    await manager.setupAll(context());
    expect(readPluginHealth('demo', { configDir, version: '1.0.0' })).toMatchObject({
      level: 'error',
      message: 'service unavailable',
    });
  });

  it('reports hook faults with the loaded plugin version used by config readers', async () => {
    const manager = createManager();
    const host = context();
    manager.register({
      id: 'demo',
      version: '2.0.0',
      setup: (ctx) =>
        ctx.hooks.on(
          'turn:after',
          () => {
            throw new Error('hook exploded');
          },
          { pluginId: ctx.pluginId },
        ),
    });
    await manager.setupAll(host);
    await host.hooks.emit('turn:after', {});
    expect(readPluginHealth('demo', { configDir, version: '2.0.0' })).toMatchObject({
      version: '2.0.0',
      level: 'error',
      message: expect.stringContaining('hook exploded'),
    });
    expect(readPluginHealth('demo', { configDir, version: '1.0.0' })).toBeNull();
  });
});

describe('PluginManager host-local status', () => {
  it('does not expose status without host metadata', async () => {
    const manager = createManager();
    let supplied: PluginContext['pluginStatus'];
    const setup = vi.fn((ctx: PluginContext) => {
      supplied = ctx.pluginStatus;
    });
    manager.register({ id: 'demo', setup });
    const report = await manager.setupAll(context(), { only: ['demo'] });
    expect(report.loaded).toEqual(['demo']);
    expect(setup).toHaveBeenCalledOnce();
    expect(supplied).toBeUndefined();
    expect(existsSync(join(configDir, 'plugin-status.json'))).toBe(false);
  });

  it('isolates two managers sharing a status file, including loaded files and load failures', async () => {
    const tui = createManager();
    const desktop = createManager();
    const tuiStatus = observeStatus(tui);
    const desktopStatus = observeStatus(desktop);
    const pluginManifest = manifest('user.demo', { requires: ['desktop'] });
    for (const manager of [tui, desktop]) {
      manager.register({ id: 'user.demo', version: '1.0.0', manifest: pluginManifest, setup: () => {} });
    }
    const tuiFile = join(configDir, 'plugins', 'tui', 'index.js');
    const desktopFile = join(configDir, 'plugins', 'desktop', 'index.js');
    const brokenFile = join(configDir, 'plugins', 'broken');
    await tui.setupAll({
      ...context(),
      pluginStateSync: {
        host: 'tui',
        loadUserPlugins: async () => ({
          loaded: [{ pluginId: 'user.demo', file: tuiFile, manifest: pluginManifest }],
          failed: [{ file: brokenFile, error: new Error('bad entry') }],
        }),
      },
    });
    await desktop.setupAll({
      ...context(),
      desktop: { host: 'desktop' },
      pluginStateSync: {
        host: 'app-server',
        loadUserPlugins: async () => ({
          loaded: [{ pluginId: 'user.demo', file: desktopFile, manifest: pluginManifest }],
          failed: [],
        }),
      },
    });
    expect(JSON.parse(readFileSync(join(configDir, 'plugin-status.json'), 'utf8')).host).toBe('app-server');
    const snapshot = tuiStatus();
    expect(snapshot.host).toBe('tui');
    expect(snapshot.plugins.find((entry) => entry.id === 'user.demo')).toMatchObject({
      status: 'skipped',
      file: tuiFile,
    });
    expect(snapshot.loadFailed).toEqual([{ file: brokenFile, status: 'failed', error: 'bad entry' }]);
    expect(desktopStatus()).toMatchObject({
      host: 'app-server',
      plugins: [
        { id: 'observer', status: 'loaded' },
        { id: 'user.demo', status: 'loaded', file: desktopFile },
      ],
      loadFailed: [],
    });
    snapshot.plugins.length = 0;
    snapshot.loadFailed[0]!.error = 'mutated';
    writeFileSync(join(configDir, 'plugin-status.json'), 'invalid shared snapshot');
    expect(tuiStatus().plugins).toHaveLength(2);
    expect(tuiStatus().loadFailed[0]!.error).toBe('bad entry');
    expect(desktopStatus().plugins).toHaveLength(2);
  });

  it('refreshes snapshots after enable, disable and retry without mixing managers', async () => {
    const manager = createManager();
    const other = createManager();
    const status = observeStatus(manager);
    const otherStatus = observeStatus(other);
    const path = join(configDir, 'plugins-state.json');
    writePluginState({ disabled: ['demo'] }, { path });
    let attempts = 0;
    manager.register({
      id: 'demo',
      setup: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('first setup failed');
      },
    });
    const host = { ...context(), pluginStateSync: { host: 'tui' as const } };
    await manager.setupAll(host);
    await other.setupAll({ ...context(), pluginStateSync: { host: 'app-server' } });
    const initial = status();
    expect(initial.plugins).toEqual([{ id: 'observer', status: 'loaded' }]);

    writePluginState({ disabled: [] }, { path });
    await manager.syncPluginState();
    expect(status().plugins).toContainEqual({ id: 'demo', status: 'failed', error: 'first setup failed' });
    writePluginState({ disabled: ['demo'] }, { path });
    await manager.syncPluginState();
    expect(status().plugins).toEqual(initial.plugins);
    writePluginState({ disabled: [] }, { path });
    await manager.syncPluginState();
    expect(status().plugins).toContainEqual({ id: 'demo', status: 'loaded' });
    writePluginState({ disabled: ['demo'] }, { path });
    await manager.syncPluginState();
    expect(status().plugins).toEqual(initial.plugins);
    expect(initial.plugins).toEqual([{ id: 'observer', status: 'loaded' }]);
    expect(otherStatus().plugins).toEqual(initial.plugins);
  });
});

describe('PluginManager session menu surface', () => {
  const menuManifest = (id: string) =>
    manifest(id, { desktop: { sessionMenu: [{ label: '快速压缩', action: 'quick' }] } });

  // 远程会话宿主只开这一面：插件能注册、能跑，但拿不到 `desktop`（面板、桌面入口都
  // 得真的有人画）。清单没声明菜单项时连注册口都不给——没入口，注册了也永远到不了。
  it('gives a menu-only host the registration surface without a desktop identity', async () => {
    const manager = createManager();
    const sessionMenus = new PluginSessionMenuRegistry();
    let seen: PluginContext | undefined;
    manager.register({
      id: 'compact',
      manifest: menuManifest('compact'),
      setup(ctx) {
        seen = ctx;
      },
    });

    const report = await manager.setupAll({ ...context(), sessionMenus }, { only: ['compact'] });
    expect(report.loaded).toEqual(['compact']);
    expect(seen?.desktop).toBeUndefined();
    expect(seen?.sessionMenu).toBeDefined();
    // 登记表本身不外漏：插件拿到的只是绑定好自己 id 的注册口。
    expect(seen).not.toHaveProperty('sessionMenus');

    seen!.sessionMenu!.register({ run: () => ({ outcome: 'success', code: 'applied', message: '压好了' }) });
    expect(await sessionMenus.get('compact')!.run({ action: 'quick' })).toEqual({
      outcome: 'success',
      code: 'applied',
      message: '压好了',
    });
  });

  it('skips a plugin declaring the surface when the host does not provide it', async () => {
    const manager = createManager();
    manager.register({
      id: 'compact',
      manifest: manifest('compact', { requires: ['sessionMenu'] }),
      setup: () => {},
    });
    const report = await manager.setupAll(context(), { only: ['compact'] });
    expect(report.skipped).toEqual([{ pluginId: 'compact', missing: ['sessionMenu'] }]);
  });

  it('keeps the legacy desktop entry on the same registry', async () => {
    const manager = createManager();
    const sessionMenus = new PluginSessionMenuRegistry();
    let seen: PluginContext | undefined;
    manager.register({
      id: 'compact',
      manifest: menuManifest('compact'),
      setup(ctx) {
        seen = ctx;
      },
    });
    await manager.setupAll(
      {
        ...context(),
        desktop: { host: 'desktop' },
        // 桌面宿主两份入口指向同一个登记表：旧插件走 `ctx.desktop.sessionMenu()`，
        // 新插件走 `ctx.sessionMenu.register()`，协议层看到的只有一个处理器。
        desktopSessionMenus: sessionMenus,
        sessionMenus,
      },
      { only: ['compact'] },
    );
    expect(seen?.desktop?.sessionMenu).toBeDefined();
    seen!.sessionMenu!.register({ run: () => ({ message: '新的' }) });
    expect(await sessionMenus.get('compact')!.run({ action: 'quick' })).toEqual({ message: '新的' });
    // 旧调用面换个处理器：同一张登记表，后注册的替换掉先注册的。
    seen!.desktop!.sessionMenu!({ run: () => ({ message: '旧的' }) });
    expect(await sessionMenus.get('compact')!.run({ action: 'quick' })).toEqual({ message: '旧的' });
  });
});

describe('plugin tool groups', () => {
  it('injects the plugin owner and display name into every tool registration', async () => {
    const manager = createManager();
    const register = vi.fn(() => ({ dispose() {} }));
    manager.register({
      id: 'example',
      manifest: manifest('example', { name: 'Example Tools' }),
      setup(ctx) {
        for (const name of ['first_action', 'different_name']) {
          ctx.tools!.register({ name, description: '', input_schema: { type: 'object' }, execute: () => '' });
        }
      },
    });
    await manager.setupAll({ ...context(), tools: { register } });
    expect(register).toHaveBeenCalledTimes(2);
    for (const call of register.mock.calls as unknown[][]) {
      expect(call[1]).toMatchObject({ group: { key: 'plugin:example', label: 'Example Tools' } });
    }
  });
});
