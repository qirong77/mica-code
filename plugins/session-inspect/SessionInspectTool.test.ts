import { describe, expect, it } from 'vitest';
import type { PluginHistoricalSession } from '@packages/mica-plugin/index.js';
import { SessionInspectTool, type SessionSource } from './SessionInspectTool.js';

const T0 = Date.parse('2026-12-08T10:00:00Z');

function sessionOf(over: Partial<PluginHistoricalSession> = {}): PluginHistoricalSession {
  return {
    id: 'session-1',
    title: '改自营报名',
    cwd: '/work',
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0 + 60_000).toISOString(),
    turnState: 'completed',
    messages: [
      { role: 'user', content: '第一问', sentAt: T0 },
      { role: 'assistant', content: '第一答', finishedAt: T0 + 30_000 },
    ],
    ...over,
  } as PluginHistoricalSession;
}

function sourceOf(sessions: PluginHistoricalSession[]): SessionSource {
  return {
    async get(id) {
      return sessions.find((session) => session.id === id) ?? null;
    },
    async listRecent(limit) {
      return sessions.slice(0, limit);
    },
  };
}

const toolFor = (sessions: PluginHistoricalSession[]) => new SessionInspectTool(sourceOf(sessions));

describe('session_inspect', () => {
  it('is read-only and parallel-safe', () => {
    const tool = toolFor([sessionOf()]);
    expect(tool.name).toBe('session_inspect');
    expect(tool.readOnly).toBe(true);
    expect(tool.parallelSafe).toBe(true);
  });

  it('lists recent sessions when no id is given', async () => {
    const text = await toolFor([sessionOf(), sessionOf({ id: 'session-2' })]).execute({});
    expect(text).toContain('最近落盘的 2 条会话');
    expect(text).toContain('session-1');
    expect(text).toContain('session-2');
  });

  it('reads the state view by default', async () => {
    const text = await toolFor([sessionOf()]).execute({ session_id: 'session-1' });
    expect(text).toContain('会话 session-1「改自营报名」');
    expect(text).toContain('[助手] 第一答');
  });

  it('resolves a unique prefix', async () => {
    const text = await toolFor([sessionOf()]).execute({ session_id: 'session-', view: 'turns' });
    expect(text).toContain('共 1 轮');
    expect(text).toContain('问：第一问');
  });

  it('refuses an ambiguous prefix and shows the candidates', async () => {
    const text = await toolFor([sessionOf(), sessionOf({ id: 'session-2' })]).execute({ session_id: 'session-' });
    expect(text).toContain('这个前缀对上不止一条');
    expect(text).toContain('session-1');
    expect(text).toContain('session-2');
  });

  it('explains what to do when the id is unknown', async () => {
    const text = await toolFor([sessionOf()]).execute({ session_id: 'nope' });
    expect(text).toContain('找不到会话：nope');
    expect(text).toContain('不带 session_id');
  });

  it('dispatches the four content views', async () => {
    const tool = toolFor([sessionOf()]);
    expect(await tool.execute({ session_id: 'session-1', view: 'turns' })).toContain('共 1 轮');
    expect(await tool.execute({ session_id: 'session-1', view: 'transcript' })).toContain('[助手] 第一答');
    expect(await tool.execute({ session_id: 'session-1', view: 'grep', pattern: '第一答' })).toContain(
      '[第1轮 · 助手]',
    );
    expect(await tool.execute({ session_id: 'session-1', view: 'tools' })).toContain('没有记录到工具调用');
  });

  it('shows tool arguments and results through the tools view', async () => {
    const session = sessionOf({
      toolCalls: [
        { afterUserMessages: 1, name: 'run_shell', input: '{"command":"bun test"}', result: '12 passed', durationMs: 900 },
      ],
    });
    const tool = toolFor([session]);

    const text = await tool.execute({ session_id: 'session-1', view: 'tools' });
    expect(text).toContain('—— 第 1 轮 · run_shell · ok · 900ms ——');
    expect(text).toContain('in:  {"command":"bun test"}');
    expect(text).toContain('out: 12 passed');
    // 轮次筛选走同一个参数名：`turn` 与 `view: "turns"` 的编号一致。
    expect(await tool.execute({ session_id: 'session-1', view: 'tools', turn: 2 })).toContain('第 2 轮没有工具调用');
  });

  it('falls back to the status view for an unknown view name', async () => {
    const text = await toolFor([sessionOf()]).execute({ session_id: 'session-1', view: 'everything' });
    expect(text).toContain('—— 最后一轮（第 1 轮）——');
  });

  it('asks for a pattern instead of failing when grep has none', async () => {
    expect(await toolFor([sessionOf()]).execute({ session_id: 'session-1', view: 'grep' })).toContain(
      'grep 要给 pattern',
    );
    expect(
      await toolFor([sessionOf()]).execute({ session_id: 'session-1', view: 'grep', pattern: '([' }),
    ).toContain('grep 要给 pattern');
  });

  it('describes the call for the tool row', () => {
    const tool = toolFor([sessionOf()]);
    expect(tool.onToolUseDisplayText({})).toBe('session inspect 最近会话');
    expect(tool.onToolUseDisplayText({ session_id: 'session-1', view: 'turns' })).toBe(
      'session inspect turns session-1',
    );
  });
});
