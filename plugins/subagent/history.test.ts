import { describe, expect, it } from 'vitest';
import type {
  PluginHistoricalSession,
  PluginHistoricalSessionInfo,
} from '@packages/mica-plugin/index.js';
import { childSession, sessionHistory, turnsFromMessages } from './history.js';

describe('turnsFromMessages', () => {
  it('opens a turn per user message and folds the answers into it', () => {
    const turns = turnsFromMessages([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第二答' }] },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.userInputs[0]?.text).toBe('第一问');
    expect(turns[0]?.text).toBe('第一答');
    expect(turns[1]?.text).toBe('第二答');
  });

  it('marks turns with unknown time instead of pretending they just happened', () => {
    const turns = turnsFromMessages([{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }]);
    expect(turns[0]?.startedAt).toBe(0);
    expect(turns[0]?.finishedAt).toBe(0);
  });

  it('keeps tool names so the history is not just prose', () => {
    const turns = turnsFromMessages([
      { role: 'user', content: '跑测试' },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'run_shell' }, { type: 'text', text: '跑完了' }] },
    ]);
    expect(turns[0]?.tools.map((tool) => tool.title)).toEqual(['run_shell']);
    expect(turns[0]?.text).toBe('跑完了');
  });

  it('skips notices: they are UI chatter, not conversation', () => {
    const turns = turnsFromMessages([
      { role: 'user', content: 'q' },
      { role: 'notice', content: '压缩完成' },
      { role: 'assistant', content: 'a' },
    ]);
    expect(turns[0]?.text).toBe('a');
    expect(turns[0]?.text).not.toContain('压缩');
  });
});

describe('historical session projections', () => {
  it('turns the host projection into a bounded turn history', () => {
    const value: PluginHistoricalSession = {
      id: 'child',
      title: '跑测试那条',
      cwd: '/repo/api',
      createdAt: '2026-11-01T09:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
      turnState: 'completed',
      messages: [{ role: 'user', content: '跑一遍' }, { role: 'assistant', content: '三个用例失败' }],
    };
    expect(sessionHistory(value)).toMatchObject({
      id: 'child',
      title: '跑测试那条',
      cwd: '/repo/api',
      totalTurns: 1,
      updatedAt: value.updatedAt,
      turnState: 'completed',
    });
    expect(sessionHistory(value).turns[0]?.text).toBe('三个用例失败');
  });

  it('projects child metadata without inventing a transcript', () => {
    const value: PluginHistoricalSessionInfo = {
      id: 'child',
      title: ' ',
      cwd: '/repo/api',
      parentSessionId: 'parent',
      createdAt: '2026-11-01T09:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
      turnState: 'aborted',
    };
    expect(childSession(value)).toMatchObject({
      id: 'child',
      title: 'child',
      cwd: '/repo/api',
      updatedAt: value.updatedAt,
      turnState: 'aborted',
    });
  });
});
