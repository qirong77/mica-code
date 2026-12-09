import { describe, expect, it, vi } from 'vitest';
import type { MicaTool } from '@packages/mica-tools/index.js';
import type { PluginContext, PluginHistoricalSession } from '@packages/mica-plugin/index.js';
import setup from './index.js';

/**
 * 装配这一层只做两件事：从宿主拿 `historicalSessions`，把工具注册进去；宿主没有这份投影时
 * 什么都不注册。能力本身在 `SessionInspectTool.test.ts`，这里钉的是「接得上」。
 */

function sessionOf(id: string, over: Partial<PluginHistoricalSession> = {}): PluginHistoricalSession {
  return {
    id,
    title: `会话 ${id}`,
    cwd: '/work',
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:05:00.000Z',
    turnState: 'completed',
    messages: [
      { role: 'user', content: '问一句' },
      { role: 'assistant', content: '答一句' },
    ],
    ...over,
  } as PluginHistoricalSession;
}

function harness(sessions: PluginHistoricalSession[] | null) {
  const tools: MicaTool[] = [];
  const disposers: (() => void)[] = [];
  const ctx = {
    pluginId: 'session-inspect',
    tools: {
      register: (tool: MicaTool) => {
        tools.push(tool);
        return { dispose() {} };
      },
    },
    historicalSessions:
      sessions === null
        ? undefined
        : {
            listRecent: vi.fn(async ({ limit }: { limit?: number } = {}) => sessions.slice(0, limit ?? 10)),
            get: vi.fn(async (id: string) => sessions.find((session) => session.id === id) ?? null),
          },
    onDispose: (fn: () => void) => {
      disposers.push(fn);
    },
  } as unknown as PluginContext;
  setup(ctx);
  return { tools, disposers };
}

describe('session-inspect 装配', () => {
  it('registers session_inspect against the host projection', async () => {
    const { tools } = harness([sessionOf('session-1')]);
    expect(tools.map((tool) => tool.name)).toEqual(['session_inspect']);
    const text = await tools[0]!.execute({ session_id: 'session-1' });
    expect(text).toContain('会话 session-1「会话 session-1」');
    expect(text).toContain('[助手] 答一句');
  });

  it('lists recent sessions without an id', async () => {
    const { tools } = harness([sessionOf('session-1'), sessionOf('session-2')]);
    expect(await tools[0]!.execute({})).toContain('最近落盘的 2 条会话');
  });

  it('registers nothing when the host has no historical projection', () => {
    const { tools } = harness(null);
    expect(tools).toEqual([]);
  });

  it('disposes the registered tool with the plugin', () => {
    const { disposers } = harness([sessionOf('session-1')]);
    expect(disposers).toHaveLength(1);
  });
});
