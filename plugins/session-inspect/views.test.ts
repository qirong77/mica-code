import { describe, expect, it } from 'vitest';
import type { PluginHistoricalSession } from '@packages/mica-plugin/index.js';
import {
  type SessionProjection,
  grepSession,
  messageText,
  projectSession,
  renderSessionList,
  renderStatus,
  renderToolCalls,
  renderTranscript,
  renderTurnIndex,
  sinceLabel,
  turnsOf,
} from './views.js';

/** 固定的时间戳：断言里只关心顺序与保留策略，不关心今天几号。 */
const T0 = Date.parse('2026-12-08T10:00:00Z');
const T1 = Date.parse('2026-12-08T10:05:00Z');
const T2 = Date.parse('2026-12-08T10:10:00Z');

function sessionOf(over: Partial<PluginHistoricalSession> = {}): PluginHistoricalSession {
  return {
    id: 'session-1',
    title: '改自营报名',
    cwd: '/work',
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T1).toISOString(),
    turnState: 'completed',
    messages: [
      { role: 'user', content: '第一问', sentAt: T0 },
      { role: 'assistant', content: '第一答', finishedAt: T1 },
      { role: 'notice', content: '压缩完成' },
      { role: 'user', content: '第二问', sentAt: T2 },
      { role: 'assistant', content: '第二答', finishedAt: T2 },
    ],
    ...over,
  } as PluginHistoricalSession;
}

const projectionOf = (over: Partial<PluginHistoricalSession> = {}): SessionProjection =>
  projectSession(sessionOf(over));

describe('messageText', () => {
  it('reads plain strings and text blocks, ignoring non-text blocks', () => {
    expect(messageText('hi')).toBe('hi');
    expect(
      messageText([
        { type: 'text', text: 'a' },
        { type: 'image', source: {} },
        { type: 'text', text: 'b' },
      ]),
    ).toBe('a\nb');
    expect(messageText(undefined)).toBe('');
  });
});

describe('turnsOf', () => {
  it('opens a turn on each user message and folds the assistant reply into it', () => {
    const turns = turnsOf(sessionOf().messages as never);
    expect(turns.map((turn) => turn.number)).toEqual([1, 2]);
    expect(turns[0]).toMatchObject({ inputs: ['第一问'], answer: '第一答' });
    expect(turns[1]).toMatchObject({ inputs: ['第二问'], answer: '第二答' });
  });

  it('keeps notices out of the conversation', () => {
    const turns = turnsOf([
      { role: 'user', content: '问' },
      { role: 'notice', content: '命令结果' },
      { role: 'assistant', content: '答' },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ answer: '答' });
  });

  it('merges consecutive user messages into the same turn', () => {
    const turns = turnsOf([
      { role: 'user', content: '第一句' },
      { role: 'user', content: '第二句' },
      { role: 'assistant', content: '答' },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.inputs).toEqual(['第一句', '第二句']);
  });

  it('keeps an assistant-only opening turn instead of dropping it', () => {
    const turns = turnsOf([
      { role: 'assistant', content: '开场' },
      { role: 'user', content: '问' },
      { role: 'assistant', content: '答' },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ inputs: [], answer: '开场' });
  });

  it('drops turns with neither side recorded', () => {
    expect(turnsOf([{ role: 'user', content: '   ' }])).toHaveLength(0);
  });
});

describe('projectSession', () => {
  it('counts conversation characters and keeps the session metadata', () => {
    const session = projectionOf();
    expect(session.id).toBe('session-1');
    expect(session.turns).toHaveLength(2);
    expect(session.chars).toBe('第一问第一答第二问第二答'.length);
  });

  it('survives a session whose messages are missing', () => {
    const session = projectSession({ id: 'x', title: '', cwd: '', updatedAt: '', turnState: 'completed' } as PluginHistoricalSession);
    expect(session.turns).toEqual([]);
    expect(session.chars).toBe(0);
  });
});

describe('sinceLabel', () => {
  it('switches units so an old session does not read as "719h ago"', () => {
    const now = T1;
    expect(sinceLabel(new Date(now - 5_000).toISOString(), now)).toBe('5s 前');
    expect(sinceLabel(new Date(now - 90_000).toISOString(), now)).toBe('1m 前');
    expect(sinceLabel(new Date(now - 3_600_000).toISOString(), now)).toBe('1h 前');
    expect(sinceLabel(new Date(now - 2 * 86_400_000).toISOString(), now)).toBe('2d 前');
    expect(sinceLabel(undefined, now)).toBe('时间不明');
  });
});

describe('renderStatus', () => {
  it('shows identity, state and the latest turn only', () => {
    const text = renderStatus(projectionOf());
    expect(text).toContain('会话 session-1「改自营报名」');
    expect(text).toContain('2 轮');
    expect(text).toContain('目录：/work');
    expect(text).toContain('—— 最后一轮（第 2 轮）——');
    expect(text).toContain('[用户] 第二问');
    expect(text).toContain('[助手] 第二答');
    // 默认视图不该把更早的轮次也带上，否则「先看状态」就失去意义。
    expect(text).not.toContain('第一答');
  });

  it('says so when the session has no conversation yet', () => {
    const text = renderStatus(projectSession(sessionOf({ messages: [] })));
    expect(text).toContain('还没有任何对话内容');
  });
});

describe('renderTurnIndex', () => {
  it('lists the newest turns with both sides on one line each', () => {
    const text = renderTurnIndex(projectionOf());
    expect(text).toContain('共 2 轮');
    expect(text).toContain('  1 ·');
    expect(text).toContain('问：第一问');
    expect(text).toContain('答：第一答');
  });

  it('reports how many older turns were left out when the limit is small', () => {
    const text = renderTurnIndex(projectionOf(), { limit: 1 });
    expect(text).toContain('只列最近 1 轮');
    expect(text).toContain('  2 ·');
    expect(text).not.toContain('问：第一问');
  });

  it('handles a session with no turns', () => {
    expect(renderTurnIndex(projectSession(sessionOf({ messages: [] })))).toContain('还没有任何一轮对话');
  });
});

describe('renderTranscript', () => {
  it('renders the requested number of turns with number and roles', () => {
    const text = renderTranscript(projectionOf(), { lastTurns: 2 });
    expect(text).toContain('显示第 1–2 轮');
    expect(text).toContain('—— 第 1 轮 ——');
    expect(text).toContain('[用户] 第一问');
    expect(text).toContain('[助手] 第二答');
  });

  it('keeps the newest turn when the budget only fits one', () => {
    const text = renderTranscript(projectionOf(), { lastTurns: 2, maxChars: 240 });
    expect(text).toContain('第二答');
    expect(text).not.toContain('第一答');
    expect(text).toContain('更早的对话没放进来');
  });

  it('can leave the user side out', () => {
    const text = renderTranscript(projectionOf(), { includeUser: false });
    expect(text).toContain('第二答');
    expect(text).not.toContain('[用户] 第二问');
  });
});

describe('grepSession', () => {
  it('returns matching lines with turn numbers and roles', () => {
    const text = grepSession(projectionOf(), { pattern: /第二答/ });
    expect(text).toContain('命中 1 处');
    expect(text).toContain('[第2轮 · 助手]');
  });

  it('searches user messages too unless asked not to', () => {
    expect(grepSession(projectionOf(), { pattern: /第一问/ })).toContain('[第1轮 · 用户]');
    expect(grepSession(projectionOf(), { pattern: /第一问/, includeUser: false })).toContain('没有命中');
  });

  it('says what it searched when nothing matches', () => {
    const text = grepSession(projectionOf(), { pattern: /不存在的词/ });
    expect(text).toContain('2 轮对话里没有命中');
  });

  it('is not affected by the global flag on the given regex', () => {
    const text = grepSession(projectionOf(), { pattern: /第/g });
    expect(text).toContain('[第1轮 · 用户]');
    expect(text).toContain('[第2轮 · 用户]');
  });

  it('searches tool arguments and results too', () => {
    const session = projectionOf({
      toolCalls: [{ afterUserMessages: 2, name: 'run_shell', input: '{"command":"bun test"}', result: '1 failed' }],
    });
    expect(grepSession(session, { pattern: /bun test/ })).toContain('[第2轮 · 工具 run_shell]');
    expect(grepSession(session, { pattern: /1 failed/ })).toContain('[第2轮 · 工具 run_shell]');
  });
});

describe('tool calls', () => {
  const withTools = () =>
    projectionOf({
      toolCalls: [
        { afterUserMessages: 1, name: 'read_file', input: '{"file_path":"a.ts"}', result: 'export {}', durationMs: 40 },
        { afterUserMessages: 2, name: 'run_shell', input: '{"command":"bun test"}', result: '12 passed', durationMs: 1_200 },
        { afterUserMessages: 2, name: 'run_shell', input: '{"command":"bun run lint"}', isError: true },
      ],
    });

  it('folds each call into the turn that was running when it happened', () => {
    const session = withTools();
    expect(session.toolCount).toBe(3);
    expect(session.turns[0]?.tools.map((call) => call.name)).toEqual(['read_file']);
    expect(session.turns[1]?.tools.map((call) => call.name)).toEqual(['run_shell', 'run_shell']);
  });

  it('keeps calls that arrived before the first user message on the opening turn', () => {
    const session = projectionOf({ toolCalls: [{ afterUserMessages: 0, name: 'list_files', input: '{}' }] });
    expect(session.turns[0]?.tools.map((call) => call.name)).toEqual(['list_files']);
  });

  it('counts tools in the status and turn index without breaking the old figures', () => {
    const session = withTools();
    expect(renderStatus(session)).toContain('工具 3 次');
    expect(renderTurnIndex(session)).toContain('工具 2 次');
  });

  it('keeps the tool calls of a session whose body was wiped', () => {
    // 正文被压缩删掉、只剩工具记录时，也要读得到「它当时干了什么」。
    const session = projectionOf({
      messages: [],
      toolCalls: [{ afterUserMessages: 0, name: 'run_shell', input: '{"command":"bun test"}', result: 'ok' }],
    });
    expect(session.toolCount).toBe(1);
    expect(renderToolCalls(session)).toContain('run_shell');
  });

  it('shows a tool line inside the transcript', () => {
    const text = renderTranscript(withTools(), { lastTurns: 2, maxChars: 8_000 });
    expect(text).toContain('[工具] read_file');
    expect(text).toContain('[工具] run_shell');
  });
});

describe('renderToolCalls', () => {
  const session = () =>
    projectionOf({
      toolCalls: [
        {
          afterUserMessages: 1,
          name: 'read_file',
          input: '{"file_path":"a.ts"}',
          result: 'export const a = 1',
          durationMs: 40,
        },
        {
          afterUserMessages: 2,
          name: 'run_shell',
          input: '{"command":"bun test"}',
          result: 'Command failed with exit code 1',
          isError: true,
          durationMs: 2_400,
        },
      ],
    });

  it('renders arguments and results per call', () => {
    const text = renderToolCalls(session());
    expect(text).toContain('2 次工具调用');
    expect(text).toContain('—— 第 1 轮 · read_file · ok · 40ms ——');
    expect(text).toContain('in:  {"file_path":"a.ts"}');
    expect(text).toContain('out: export const a = 1');
    expect(text).toContain('—— 第 2 轮 · run_shell · 错误 · 2.4s ——');
  });

  it('filters by turn and says when that turn has none', () => {
    expect(renderToolCalls(session(), { turn: 1 })).toContain('read_file');
    expect(renderToolCalls(session(), { turn: 1 })).not.toContain('run_shell');
    expect(renderToolCalls(session(), { turn: 9 })).toContain('第 9 轮没有工具调用');
  });

  it('truncates results to the requested budget and keeps the newest calls', () => {
    const long = 'x'.repeat(5_000);
    const projection = projectionOf({
      toolCalls: [
        { afterUserMessages: 1, name: 'read_file', input: '{}', result: long },
        { afterUserMessages: 2, name: 'run_shell', input: '{}', result: long },
      ],
    });
    const text = renderToolCalls(projection, { limit: 1, maxChars: 200 });
    expect(text).toContain('只列最近 1 次');
    expect(text).not.toContain('read_file');
    expect(text.match(/x{200}/)).not.toBeNull();
    expect(text).not.toContain('x'.repeat(201));
  });

  it('explains an empty projection instead of printing a blank view', () => {
    expect(renderToolCalls(projectionOf())).toContain('没有记录到工具调用');
  });
});

describe('renderSessionList', () => {
  it('lists ids newest first with a hint for the next call', () => {
    const text = renderSessionList([projectionOf(), projectionOf({ id: 'session-2', title: '' })]);
    expect(text).toContain('最近落盘的 2 条会话');
    expect(text).toContain('session-1');
    expect(text).toContain('（无标题）');
    expect(text).toContain('session_inspect({ session_id: "<id>", view: "turns" })');
  });

  it('says so when the store has nothing', () => {
    expect(renderSessionList([])).toContain('没有读到任何已落盘会话');
  });
});
