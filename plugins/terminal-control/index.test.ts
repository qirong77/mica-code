import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import setup, { TERMINAL_PROMPT } from './index.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeContext(home: string) {
  const toolRegistrations: Array<{ name: string; icon?: string }> = [];
  const promptSections: Array<{ id: string; label?: string; render: () => string }> = [];
  const ctx = {
    pluginId: 'terminal-control',
    paths: { config: home },
    tools: {
      register: (tool: { name: string }, registerOptions: { icon?: string }) => {
        toolRegistrations.push({ name: tool.name, icon: registerOptions?.icon });
        return { dispose: vi.fn() };
      },
    },
    prompt: {
      section: (section: { id: string; label?: string; render: () => string }) => {
        promptSections.push(section);
        return { dispose: vi.fn() };
      },
    },
    health: { report: vi.fn(), clear: vi.fn(), read: vi.fn() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onDispose: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, toolRegistrations, promptSections };
}

it('registers terminal_control and its prompt when the desktop service address exists', () => {
  vi.stubEnv('MICA_TERMINAL_URL', 'http://127.0.0.1:8787/remote/terminal');
  vi.stubEnv('MICA_TERMINAL_OWNER', 'sess-1');
  const home = mkdtempSync(join(tmpdir(), 'mica-terminal-control-'));
  homes.push(home);
  const { ctx, toolRegistrations, promptSections } = fakeContext(home);
  setup(ctx);
  expect(toolRegistrations).toEqual([{ name: 'terminal_control', icon: '🖥️' }]);
  const section = promptSections.find((entry) => entry.id === 'usage');
  expect(section?.render()).toBe(TERMINAL_PROMPT);
  expect(TERMINAL_PROMPT).toContain('terminal_control');
  expect(TERMINAL_PROMPT).toContain('run_shell');
});

it('does not register the tool when the service address is missing', () => {
  vi.stubEnv('MICA_TERMINAL_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-terminal-control-off-'));
  homes.push(home);
  const { ctx, toolRegistrations, promptSections } = fakeContext(home);
  setup(ctx);
  expect(toolRegistrations).toEqual([]);
  expect(promptSections).toEqual([]);
});

