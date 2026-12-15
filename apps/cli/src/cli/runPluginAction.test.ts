import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({ disposed: vi.fn() }));
vi.mock('@packages/mica-official-plugins/index.js', async () => {
  return {
    officialDefaultDisabledPluginIds: [],
    officialPlugins: [
      {
        id: 'demo-handoff',
        manifest: {
          actions: [{ key: 'open-review' }],
          settings: [
            {
              key: 'target',
              label: 'Target',
              type: 'select',
              optionsAction: 'list-targets',
              createAction: 'create-target',
            },
          ],
          desktopSessionMenu: [],
        },
        setup(ctx: any) {
          const action = ctx.actions?.register('open-review', (input: { cwd?: string }) =>
            input.cwd
              ? { newSession: { prompt: '去复盘', cwd: input.cwd, send: false } }
              : { message: '无法确定复盘工作区' },
          );
          const list = ctx.actions?.register('list-targets', () => ({
            options: [{ value: 'one', label: 'One' }],
          }));
          const create = ctx.actions?.register('create-target', ({ values }: { values: Record<string, string> }) => ({
            options: [
              { value: 'one', label: 'One' },
              { value: values.createName, label: values.createName },
            ],
          }));
          for (const disposable of [action, list, create]) if (disposable) ctx.onDispose(() => disposable.dispose());
        },
      },
      {
        id: 'broken',
        manifest: { actions: [{ key: 'run' }], desktopSessionMenu: [] },
        setup(ctx: any) {
          ctx.onDispose(probe.disposed);
          throw new Error('setup detail');
        },
      },
    ],
  };
});

import { runPluginAction } from './runPluginAction.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function home() {
  const root = mkdtempSync(join(tmpdir(), 'mica-action-host-'));
  homes.push(root);
  vi.stubEnv('MICA_HOME', root);
  vi.stubEnv('MICA_PLUGIN_LOG', '0');
  return root;
}

describe('one-shot plugin action host', () => {
  it('opens review for the supplied workspace without starting recording or rebuilding', async () => {
    const root = home();
    const cwd = join(root, 'workspace with spaces');
    const result = await runPluginAction({ pluginId: 'demo-handoff', action: 'open-review', cwd });
    expect(result).toMatchObject({ ok: true, newSession: { cwd, send: false } });
    expect(existsSync(join(root, 'plugin-data', 'demo-handoff', 'state.json'))).toBe(false);
    expect(existsSync(join(root, 'plugin-health', 'demo-handoff.json'))).toBe(false);
  });

  it('does not invent a workspace when no context was provided', async () => {
    home();
    const result = await runPluginAction({ pluginId: 'demo-handoff', action: 'open-review' });
    expect(result.ok).toBe(true);
    expect(result.newSession).toBeUndefined();
    expect(result.message).toBeTruthy();
  });

  it('allows actions referenced by dynamic select settings', async () => {
    home();
    expect(
      await runPluginAction({
        pluginId: 'demo-handoff',
        action: 'list-targets',
        values: { target: '' },
      }),
    ).toEqual({ ok: true, options: [{ value: 'one', label: 'One' }] });
    expect(
      await runPluginAction({
        pluginId: 'demo-handoff',
        action: 'create-target',
        values: { createName: 'Two' },
      }),
    ).toMatchObject({
      ok: true,
      options: [
        { value: 'one', label: 'One' },
        { value: 'Two', label: 'Two' },
      ],
    });
  });

  it('returns the setup cause and releases partial registrations', async () => {
    home();
    const result = await runPluginAction({ pluginId: 'broken', action: 'run' });
    expect(result).toMatchObject({ ok: false, code: 'action_not_registered' });
    expect(result.error).toContain('setup detail');
    expect(probe.disposed).toHaveBeenCalledTimes(1);
  });

  it('rejects relative workspace paths before setup', async () => {
    home();
    expect(await runPluginAction({ pluginId: 'demo-handoff', action: 'open-review', cwd: 'relative' })).toMatchObject({
      ok: false,
      code: 'invalid_cwd',
    });
  });
});
