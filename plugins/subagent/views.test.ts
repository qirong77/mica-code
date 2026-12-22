import { describe, expect, it } from 'vitest';
import type { SubagentEntry } from './registry.js';
import { SubagentTranscript } from './transcript.js';
import {
  type TranscriptSource,
  grepTranscript,
  renderCollect,
  renderTranscript,
  renderTurnIndex,
  sinceLabel,
  taskHeadline,
} from './views.js';

const turnStarted = (id = 't1') => ({ method: 'turn/started', params: { turn: { id } } });
const turnCompleted = (status = 'completed') => ({
  method: 'turn/completed',
  params: { turn: { id: 't1', status } },
});
const toolStarted = (id: string, title: string) => ({
  method: 'item/started',
  params: { item: { type: 'commandExecution', id, displayText: title } },
});

/** 同时满足「条目」与「内容视图来源」两种形状：同一个转录的两个入口。 */
function entryFor(transcript: SubagentTranscript): SubagentEntry & TranscriptSource {
  return {
    id: 'child-1',
    title: 'probe',
    cwd: '/tmp',
    createdAt: Date.now(),
    transcript,
    process: { transcript, closed: false, describeFailure: () => '' },
  } as unknown as SubagentEntry & TranscriptSource;
}

/** 跑一轮：投一句话，中间调一个工具，最后给一段正文。 */
function completeTurn(transcript: SubagentTranscript, question: string, answer: string, id = 't1') {
  transcript.recordUserInput(question);
  transcript.apply(turnStarted(id));
  transcript.apply(toolStarted(`c-${id}`, 'run_shell bun run test'));
  transcript.apply({ method: 'item/agentMessage/delta', params: { delta: answer } });
  transcript.apply(turnCompleted());
}

describe('user inputs', () => {
  it('attaches a recorded input to the turn it caused', () => {
    const transcript = new SubagentTranscript();
    transcript.recordUserInput('跑一遍测试');
    transcript.apply(turnStarted());
    expect(transcript.activeTurn?.userInputs.map((input) => input.text)).toEqual(['跑一遍测试']);
    // 归属之后就清空，不会串到下一轮。
    transcript.apply(turnCompleted());
    transcript.apply(turnStarted('t2'));
    expect(transcript.activeTurn?.userInputs).toEqual([]);
  });

  it('keeps a steer pending until the host dequeues it', () => {
    const transcript = new SubagentTranscript();
    transcript.recordUserInput('第一句');
    transcript.apply(turnStarted());
    transcript.recordUserInput('补充一句');
    // after_iteration 的消息可能落进下一轮，发出去那一刻无从判断，先不归属。
    expect(transcript.activeTurn?.userInputs.map((input) => input.text)).toEqual(['第一句']);

    const claimed = transcript.apply({
      method: 'mica/queue/dequeue',
      params: { input: { id: 'q1', text: '补充一句' } },
    });
    expect(claimed).toBe(true);
    expect(transcript.activeTurn?.userInputs.map((input) => input.text)).toEqual(['第一句', '补充一句']);
  });

  it('moves a steer to the next turn when the current one already finished', () => {
    const transcript = new SubagentTranscript();
    transcript.recordUserInput('第一句');
    transcript.apply(turnStarted('t1'));
    transcript.recordUserInput('补充一句');
    transcript.apply(turnCompleted());

    // 这一轮结束了才被消费：不能塞回已收尾的上一轮，否则对话里就是「问了却没答」。
    expect(transcript.apply({ method: 'mica/queue/dequeue', params: { input: { text: '补充一句' } } })).toBe(false);
    transcript.apply(turnStarted('t2'));
    expect(transcript.activeTurn?.userInputs.map((input) => input.text)).toEqual(['补充一句']);
  });

  it('drops an input whose request never went out', () => {
    const transcript = new SubagentTranscript();
    const token = transcript.recordUserInput('这条没发出去');
    transcript.dropUserInput(token);
    transcript.apply(turnStarted());
    // 发失败的消息不能留在对话里：读起来像用户说过一句它其实没收到的话。
    expect(transcript.activeTurn?.userInputs).toEqual([]);
  });

  it('counts a new input as a visible change so status stops being quiet', () => {
    const transcript = new SubagentTranscript();
    const before = transcript.revision;
    transcript.recordUserInput('新的一句话');
    expect(transcript.revision).toBeGreaterThan(before);
  });
});

describe('renderTranscript', () => {
  it('shows the conversation without tools or thinking', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '跑一遍测试', '三个用例失败：module-a');
    const text = renderTranscript(entryFor(transcript));

    expect(text).toContain('[用户] 跑一遍测试');
    expect(text).toContain('[助手] 三个用例失败：module-a');
    // 工具行与思考不属于「对话」：要看它们是 subagent_inspect 的事。
    expect(text).not.toContain('run_shell bun run test');
    expect(text).not.toContain('工具调用');
  });

  it('can leave the user side out when only the answer matters', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '跑一遍测试', '三个用例失败');
    const text = renderTranscript(entryFor(transcript), { includeUser: false });
    expect(text).not.toContain('跑一遍测试');
    expect(text).toContain('三个用例失败');
  });

  it('reads only the latest turn by default', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '第一问', '第一答', 't1');
    completeTurn(transcript, '第二问', '第二答', 't2');

    const one = renderTranscript(entryFor(transcript));
    expect(one).toContain('第二答');
    expect(one).not.toContain('第一答');

    const both = renderTranscript(entryFor(transcript), { lastTurns: 2 });
    expect(both).toContain('第一答');
    expect(both).toContain('第二答');
  });

  it('stops at the character budget and says how much it skipped', () => {
    const transcript = new SubagentTranscript();
    for (let index = 0; index < 4; index++) {
      completeTurn(transcript, `问 ${index}`, '答'.repeat(3_000), `t${index}`);
    }
    const text = renderTranscript(entryFor(transcript), { lastTurns: 4, maxChars: 5_000 });

    // 预算比总内容小得多：必须截断，而且不能悄悄截——丢了几轮要写出来。
    expect(text.length).toBeLessThan(6_500);
    expect(text).toContain('没放进来');
    // 保新丢旧：最新一轮必须在，最早那轮被预算挤掉。
    expect(text).toContain('问 3');
    expect(text).not.toContain('问 0');
  });

  it('counts questions, errors and headings against the total character budget', () => {
    const transcript = new SubagentTranscript();
    for (let index = 0; index < 4; index++) {
      completeTurn(transcript, `最新问题 ${index}\n${'问'.repeat(2_000)}`, '答'.repeat(6_000), `t${index}`);
      transcript.turns.at(-1)!.error = '错误'.repeat(2_000);
    }
    for (const maxChars of [240, 500, 2_000, 5_000]) {
      const text = renderTranscript(entryFor(transcript), { lastTurns: 4, maxChars });
      expect(text.length).toBeLessThanOrEqual(maxChars);
      expect(text).toContain('[助手]');
      expect(text).not.toContain('最新问题 0');
    }
  });

  it('handles a session that has not said anything yet', () => {
    expect(renderTranscript(entryFor(new SubagentTranscript()))).toContain('还没有任何一轮对话');
  });
});

describe('renderTurnIndex', () => {
  it('gives one line per turn with its question and answer', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '跑一遍测试', '三个用例失败', 't1');
    completeTurn(transcript, '修一下它们', '已经修好', 't2');
    const text = renderTurnIndex(entryFor(transcript));

    expect(text).toContain('共 2 轮');
    expect(text).toContain('问：跑一遍测试');
    expect(text).toContain('答：已经修好');
    // 索引是索引：不能把正文全文搬进来。
    expect(text.length).toBeLessThan(1_200);
  });

  it('honours limit and numbers the turns from the whole list', () => {
    const transcript = new SubagentTranscript();
    for (let index = 0; index < 3; index++) {
      completeTurn(transcript, `问 ${index}`, `答 ${index}`, `t${index}`);
    }
    const text = renderTurnIndex(entryFor(transcript), { limit: 2 });
    expect(text).toContain('只列最近 2 轮');
    // 只列最后两轮，但编号仍然是 2 / 3——否则读的人会以为第一轮就是它。
    expect(text).toContain('  2 ·');
    expect(text).toContain('  3 ·');
    expect(text).not.toContain('  1 ·');
  });
});

describe('grepTranscript', () => {
  it('returns matching lines with the turn and speaker', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '查一下为什么挂', '报错是 Cannot find module a', 't1');
    completeTurn(transcript, '再查一次', '还是 Cannot find module a', 't2');

    const text = grepTranscript(entryFor(transcript), { pattern: /Cannot find module/ });
    expect(text).toContain('命中 2 处');
    expect(text).toContain('[第1轮 · 助手]');
    expect(text).toContain('[第2轮 · 助手]');
  });

  it('searches what the user said as well', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '只看 module-a 那个包', '好的', 't1');
    expect(grepTranscript(entryFor(transcript), { pattern: /module-a/ })).toContain('[第1轮 · 用户]');
  });

  it('caps the matches and reports the remainder', () => {
    const transcript = new SubagentTranscript();
    const noisy = Array.from({ length: 20 }, (_, index) => `第 ${index} 行命中 target`).join('\n');
    completeTurn(transcript, '一堆命中', noisy, 't1');

    const text = grepTranscript(entryFor(transcript), { pattern: /target/, maxMatches: 3 });
    expect(text).toContain('命中 20 处');
    expect(text).toContain('另有 17 处未列出');
  });

  it('does not skip lines when the pattern carries the g flag', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, 'q', 'hit\nhit\nhit', 't1');
    // 带 g 的正则 test() 有 lastIndex 状态，逐行匹配会隔行漏；这里必须 3 处全中。
    expect(grepTranscript(entryFor(transcript), { pattern: /hit/g })).toContain('命中 3 处');
  });

  it('says so when nothing matches', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '问', '答', 't1');
    expect(grepTranscript(entryFor(transcript), { pattern: /不存在的东西/ })).toContain('没有命中');
  });

  it('bounds excerpts even when a wildcard matches an entire long line', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, 'q', 'x'.repeat(24_000));
    expect(grepTranscript(entryFor(transcript), { pattern: /.*/ }).length).toBeLessThan(500);
  });

  it('searches tool output when asked, and points at it when not', () => {
    const transcript = new SubagentTranscript();
    transcript.apply(turnStarted('t1'));
    transcript.apply(toolStarted('c1', 'run_shell bun run test'));
    transcript.apply({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: 'c1', delta: 'error: Cannot find module a\n1 test failed' },
    });
    transcript.apply(turnCompleted());

    // 默认只搜对话：错误串在工具输出里，这次搜不到——但要说清它在哪。
    const textOnly = grepTranscript(entryFor(transcript), { pattern: /Cannot find/ });
    expect(textOnly).toContain('工具输出里有 1 处');
    expect(textOnly).toContain('subagent_inspect({ view: "grep", scope: "tools" })');

    const tools = grepTranscript(entryFor(transcript), { pattern: /Cannot find/, scope: 'tools' });
    expect(tools).toContain('[第1轮 · 工具]');
    expect(tools).toContain('Cannot find module a');
  });
});

describe('sinceLabel', () => {
  it('reads as seconds, minutes and hours ago', () => {
    const now = 1_000_000;
    expect(sinceLabel(now - 8_000, now)).toBe('8s 前');
    expect(sinceLabel(now - 5 * 60_000, now)).toBe('5m 前');
    expect(sinceLabel(now - 3 * 3_600_000, now)).toBe('3h 前');
    // 磁盘上的子会话常常是几天前派的：小时一直涨上去既难读也看不出「那是上次开机前的事」。
    expect(sinceLabel(now - 30 * 86_400_000, now)).toBe('30d 前');
  });

  it('says nothing rather than inventing a time for seeded history', () => {
    expect(sinceLabel(0)).toBe('—');
  });
});

describe('renderCollect', () => {
  it('renders the tagged receipt as one labelled conclusion line', () => {
    const transcript = new SubagentTranscript();
    completeTurn(
      transcript,
      '做 X',
      '过程说明。\n<conclusion>做完了</conclusion>\n<changes>a.ts</changes>\n<verification>bun test 通过</verification>\n<remaining>无</remaining>',
    );
    const text = renderCollect([entryFor(transcript)]);
    expect(text).toContain('结论：做完了 · 改动：a.ts · 验证：bun test 通过 · 遗留：无');
    expect(text).not.toContain('<conclusion>');
  });

  it('falls back to the last four lines without doubling an explicit 结论 label', () => {
    const transcript = new SubagentTranscript();
    completeTurn(transcript, '做 X', '正文很长的一段过程说明。\n结论：做完了\n改动：a.ts\n验证：bun test 通过\n遗留：无');
    const text = renderCollect([entryFor(transcript)]);
    expect(text).toContain('结论：做完了 改动：a.ts 验证：bun test 通过 遗留：无');
    expect(text).not.toContain('结论：结论：');
  });

  it('gives one block per child with its conclusion and failed tools', () => {
    const first = new SubagentTranscript();
    first.recordUserInput('跑测试');
    first.apply(turnStarted('t1'));
    first.apply(toolStarted('c1', 'bun run test'));
    first.apply({ method: 'item/completed', params: { item: { id: 'c1', type: 'commandExecution', status: 'error' } } });
    first.apply({ method: 'item/agentMessage/delta', params: { delta: '三个用例失败：module-a' } });
    first.apply(turnCompleted());
    const second = new SubagentTranscript();
    const text = renderCollect([entryFor(first), { ...entryFor(second), id: 'child-2' } as SubagentEntry]);

    expect(text).toContain('2 个子会话');
    expect(text).toContain('child-1');
    expect(text).toContain('结论：');
    expect(text).toContain('三个用例失败');
    // 空的那个不能因为「没有轮次」就整块消失：用户要知道它还没开始干。
    expect(text).toContain('还没有任何一轮对话');
  });

  it('says how to get started when nothing is running', () => {
    expect(renderCollect([])).toContain('subagent_drive');
  });
});

describe('taskHeadline', () => {
  it('reads the goal tag, or falls back to a cleaned first line', () => {
    expect(taskHeadline('<goal>修复登录超时</goal>\n<boundary>只改 desktop</boundary>')).toBe('修复登录超时');
    expect(taskHeadline('目标：修复登录超时\n边界：只改 desktop')).toBe('修复登录超时');
    expect(taskHeadline('# Review 改动')).toBe('Review 改动');
    expect(taskHeadline('\n\n  第一行  \n第二行')).toBe('第一行');
    expect(taskHeadline('')).toBe('');
  });
});
