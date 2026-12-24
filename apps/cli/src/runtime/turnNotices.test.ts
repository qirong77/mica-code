import { describe, expect, it, vi } from 'vitest';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import {
  TurnNoticeLog,
  createTurnNoticePublisher,
  createRetryNotice,
  createRetryRecoveredNotice,
  createTurnErrorNotice,
  mergeInFlightUserMessage,
  type TurnNotice,
} from './turnNotices.js';

function notice(content: string, command = '/note'): TurnNotice {
  return { role: 'notice', content, variant: 'error', command };
}

describe('TurnNoticeLog', () => {
  it('threads notices back to the position they were created at', () => {
    const base: MicaUiConversationMessage[] = [];
    const log = new TurnNoticeLog(() => base);
    base.push({ role: 'user', content: 'one' });
    log.append(notice('failed turn 1'));
    base.push({ role: 'assistant', content: 'answer 1' });
    base.push({ role: 'user', content: 'two' });
    log.append(notice('failed turn 2'));
    base.push({ role: 'assistant', content: 'answer 2' });

    expect(log.compose().map((message) => message.content)).toEqual([
      'one',
      'failed turn 1',
      'answer 1',
      'two',
      'failed turn 2',
      'answer 2',
    ]);
  });

  it('restores notices from a persisted conversation and keeps their order', () => {
    const base: MicaUiConversationMessage[] = [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'answer 1' },
      { role: 'user', content: 'two' },
    ];
    const log = new TurnNoticeLog(() => base);
    log.restore([
      { role: 'user', content: 'one' },
      { role: 'notice', content: 'failed', variant: 'error', command: '/error' },
      { role: 'assistant', content: 'answer 1' },
      { role: 'user', content: 'two' },
    ]);

    expect(log.compose().map((message) => message.content)).toEqual(['one', 'failed', 'answer 1', 'two']);
    expect(log.compose()[1]).toMatchObject({ role: 'notice', variant: 'error', command: '/error' });
  });

  it('updates a repeated notice for the same turn in place', () => {
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.upsert(notice('retry 1', '/retry'));
    log.upsert(notice('retry 2', '/retry'));

    expect(log.size).toBe(1);
    expect(log.compose().map((message) => message.content)).toEqual(['one', 'retry 2']);
  });

  it('rewrites the same notice in place even after the turn committed text', () => {
    // 重试成功后正文已经提交进历史：同一条提示换了状态，位置不动，也不该多出一条。
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.upsert(createRetryNotice(new Error('socket closed'), 1, 5, 2_000));
    base.push({ role: 'assistant', content: 'answer' });
    log.upsert(createRetryRecoveredNotice(new Error('socket closed'), 1, 5), { inPlace: true });

    expect(log.size).toBe(1);
    expect(log.compose()).toEqual([
      { role: 'user', content: 'one' },
      {
        role: 'notice',
        content: '重试成功（第 1/5 次）\n错误：socket closed',
        variant: 'success',
        command: '/retry',
      },
      { role: 'assistant', content: 'answer' },
    ]);
  });

  it('replaces a running progress notice wherever it sits', () => {
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.upsert({ role: 'notice', content: 'compacting', variant: 'compact', command: '/compact', status: 'running' });
    base.push({ role: 'assistant', content: 'answer' });
    log.upsert({ role: 'notice', content: 'compacted', variant: 'compact', command: '/compact', status: 'success' });

    expect(log.size).toBe(1);
    expect(log.compose().map((message) => message.content)).toEqual(['one', 'compacted', 'answer']);
  });

  it('keeps a single row for status notices that ask to replace', () => {
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.upsert(notice('会话压缩：500K → 90K', 'session-compact'), { replace: true });
    base.push({ role: 'assistant', content: 'answer 1' });
    base.push({ role: 'user', content: 'two' });
    log.upsert(notice('会话压缩：680K → 145K', 'session-compact'), { replace: true });

    expect(log.size).toBe(1);
    // 旧条目撤掉、新条目落在当前位置：否则最新结论会被埋在用户已经滚过去的那段对话里。
    expect(log.compose().map((message) => message.content)).toEqual([
      'one',
      'answer 1',
      'two',
      '会话压缩：680K → 145K',
    ]);
  });

  it('still appends event notices that do not ask to replace', () => {
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.upsert({ role: 'notice', content: '提交成功 1', command: '/commit', status: 'success' });
    base.push({ role: 'assistant', content: 'answer' });
    log.upsert({ role: 'notice', content: '提交成功 2', command: '/commit', status: 'success' });

    expect(log.size).toBe(2);
  });

  it('clamps notices when the history shrank', () => {
    const base: MicaUiConversationMessage[] = [{ role: 'user', content: 'one' }];
    const log = new TurnNoticeLog(() => base);
    log.restore([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'two' },
      { role: 'notice', content: 'late', variant: 'error', command: '/error' },
    ]);

    expect(log.compose().map((message) => message.content)).toEqual(['one', 'late']);
  });

  it('keeps a turn notice behind the in-flight prompt', () => {
    const base: MicaUiConversationMessage[] = [
      { role: 'user', content: 'previous' },
      { role: 'assistant', content: 'answer' },
    ];
    const log = new TurnNoticeLog(() => base);
    log.upsert(notice('retry', '/retry'));

    const composed = log.compose([{ role: 'user', content: 'pending' }]);
    expect(composed.map((message) => message.content)).toEqual(['previous', 'answer', 'pending', 'retry']);
  });

  it('drops the notices on clear', () => {
    const log = new TurnNoticeLog(() => [{ role: 'user', content: 'one' }]);
    log.append(notice('failed'));
    log.clear();
    expect(log.size).toBe(0);
    expect(log.compose()).toHaveLength(1);
  });

  it('drops old process receipts and keeps the records that describe what happened', () => {
    const log = new TurnNoticeLog(() => [{ role: 'user', content: 'one' }]);
    log.append({ role: 'notice', content: '摘要生成中', variant: 'digest', status: 'running', command: 'digest:0' });
    log.append({ role: 'notice', content: '重试成功', variant: 'success', command: '/retry' });
    log.append({ role: 'notice', content: '摘要未生成', variant: 'digest', status: 'warning', command: 'digest:1' });
    log.append({ role: 'notice', content: '摘要', variant: 'digest', status: 'info', command: 'digest:2' });
    log.append({ role: 'notice', content: 'commit 完成', variant: 'commit', status: 'success', command: '/commit' });
    log.append({ role: 'notice', content: '请求失败', variant: 'error', command: '/error' });

    // 重试结果与两张已生成的摘要都撤掉；生成中的摘要还没结果，留着收尾。
    expect(log.dropProcessReceipts()).toBe(3);
    expect(
      log
        .compose()
        .filter((message) => message.role === 'notice')
        .map((message) => message.content),
    ).toEqual(['摘要生成中', 'commit 完成', '请求失败']);
    expect(log.dropProcessReceipts()).toBe(0);
  });

  it('ignores malformed persisted notices', () => {
    const log = new TurnNoticeLog(() => []);
    log.restore([{ role: 'notice' }, { role: 'notice', content: '' }, null, 'junk', { role: 'user', content: 'hi' }]);
    expect(log.size).toBe(0);
  });
});

describe('notice message builders', () => {
  it('swaps the raw prompt for the display text without moving it', () => {
    const pending: MicaUiConversationMessage = { role: 'user', content: '（插件）巡检：群 A' };
    const messages: MicaUiConversationMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '在' },
      { role: 'user', content: '【巡检】请检查频道更新' },
      { role: 'assistant', content: '收到' },
      pending,
    ];

    const merged = mergeInFlightUserMessage(messages, {
      message: pending,
      rawContent: '【巡检】请检查频道更新',
    });

    expect(merged.map((message) => message.content)).toEqual(['你好', '在', '（插件）巡检：群 A', '收到']);
  });

  it('matches text blocks against plain text (provider history vs input)', () => {
    const pending: MicaUiConversationMessage = { role: 'user', content: '（插件）标题' };
    const merged = mergeInFlightUserMessage(
      [{ role: 'user', content: [{ type: 'text', text: '长提示词' }] }, pending],
      { message: pending, rawContent: '长提示词' },
    );
    expect(merged).toEqual([{ role: 'user', content: '（插件）标题' }]);
  });

  it('leaves the history alone when the raw prompt is not there', () => {
    const pending: MicaUiConversationMessage = { role: 'user', content: '（插件）标题' };
    const messages: MicaUiConversationMessage[] = [{ role: 'user', content: '上一轮' }, pending];
    expect(mergeInFlightUserMessage(messages, { message: pending, rawContent: '这一轮' })).toBe(messages);
  });

  // compact 会把已落盘那条用户消息里的图片块换成占位文本，正文与 `RuntimeInput` 不再逐字
  // 相等；按原文比较就会合并不上，末尾的展示副本留下来变成第二条用户气泡（重开 APP 读回
  // conversationMessages 时最明显）。
  it('merges the in-flight prompt after compaction rewrote its images', () => {
    const raw: MicaUiConversationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'bug1：https://example.com/detail/1\nbug2：' },
        { type: 'text', text: '[Image](~/.mica/images/a.png)' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
        { type: 'text', text: ' ' },
        { type: 'text', text: '[Image](~/.mica/images/b.png)' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BB==' } },
      ],
    };
    const compacted: MicaUiConversationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'bug1：https://example.com/detail/1\nbug2：' },
        { type: 'text', text: '[Image](~/.mica/images/a.png)' },
        { type: 'text', text: '[image omitted during compact]' },
        { type: 'text', text: ' ' },
        { type: 'text', text: '[Image](~/.mica/images/b.png)' },
        { type: 'text', text: '[image omitted during compact]' },
      ],
    };
    const merged = mergeInFlightUserMessage([compacted, { role: 'assistant', content: '两个 bug 我先分别定性' }, raw], {
      message: raw,
      rawContent: raw.content,
    });
    expect(merged).toEqual([compacted, { role: 'assistant', content: '两个 bug 我先分别定性' }]);
  });

  it('merges a media-only prompt by its image references', () => {
    const raw: MicaUiConversationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '[Image](~/.mica/images/a.png)' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      ],
    };
    const compacted: MicaUiConversationMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '[Image](~/.mica/images/a.png)' },
        { type: 'text', text: '[image omitted during compact]' },
      ],
    };
    const merged = mergeInFlightUserMessage([compacted, raw], { message: raw, rawContent: raw.content });
    expect(merged).toEqual([compacted]);
  });

  it('formats the retry hint with the attempt and the delay', () => {
    expect(createRetryNotice(new Error('socket closed'), 2, 5, 10_000)).toEqual({
      role: 'notice',
      content: '请求暂时失败，将在 10s 后自动重试（第 2/5 次）\n错误：socket closed',
      variant: 'error',
      command: '/retry',
    });
  });

  it('keeps the attempt and the reason when the retry lands', () => {
    // 重试成功后同一条提示换成结论：次数与错误原因留着，红转绿只换「在等」那句。
    expect(createRetryRecoveredNotice(new Error('socket closed'), 2, 5)).toEqual({
      role: 'notice',
      content: '重试成功（第 2/5 次）\n错误：socket closed',
      variant: 'success',
      command: '/retry',
    });
  });

  it('formats the final failure', () => {
    expect(createTurnErrorNotice('boom')).toEqual({
      role: 'notice',
      content: '请求失败: boom',
      variant: 'error',
      command: '/error',
    });
  });
});

describe('createTurnNoticePublisher', () => {
  function mount() {
    const base: MicaUiConversationMessage[] = [];
    const log = new TurnNoticeLog(() => base);
    const save = vi.fn();
    const push = vi.fn();
    const publisher = createTurnNoticePublisher({ log: () => log, save, onNotice: push });
    return { base, log, save, push, publisher };
  }

  it('saves and pushes outside a transaction', () => {
    const h = mount();
    h.base.push({ role: 'user', content: 'task' });
    h.publisher.show({ role: 'notice', content: 'done' });

    expect(h.save).toHaveBeenCalledOnce();
    expect(h.save.mock.calls[0]?.[0]).toEqual([{ role: 'user', content: 'task' }, { role: 'notice', content: 'done' }]);
    expect(h.push).toHaveBeenCalledOnce();
  });

  it('removes a rejected staged notice while retaining later independent notices', () => {
    const { publisher, log } = mount();
    publisher.show({ role: 'notice', content: 'before' });
    const rollback = publisher.transaction(() => publisher.show({ role: 'notice', content: 'staged' }));
    publisher.show({ role: 'notice', content: 'later' });
    rollback();
    expect(log.compose().map((m) => m.content)).toEqual(['before', 'later']);
  });

  it('discards a notice whose ordinary save failed', () => {
    const h = mount();
    h.save.mockImplementationOnce(() => { throw new Error('save failed'); });
    expect(() => h.publisher.show({ role: 'notice', content: 'draft' })).toThrow('save failed');
    expect(h.log.compose()).toEqual([]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it('saves a pre-turn notice together with the in-flight user message', () => {
    const h = mount();
    h.publisher.show({ role: 'notice', content: '请求正在重试' }, {}, [
      { role: 'user', content: '第一句' },
    ]);

    expect(h.save).toHaveBeenCalledOnce();
    expect(h.save.mock.calls[0]?.[0]).toEqual([
      { role: 'user', content: '第一句' },
      { role: 'notice', content: '请求正在重试' },
    ]);
    expect(h.push).toHaveBeenCalledOnce();
  });

  it('keeps a transaction notice in the log without a second write or push', () => {
    const h = mount();
    h.base.push({ role: 'user', content: 'task' });

    h.publisher.transaction(() => {
      h.publisher.show({ role: 'notice', content: '自动压缩完成' });
      // 事务里的保存由调用方那一次完成：这里不该再单独写盘或推送。
    });

    expect(h.save).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
    // 通知已经在日志里，提交那一次保存（`compose()`）会带上它。
    expect(h.log.compose()).toEqual([{ role: 'user', content: 'task' }, { role: 'notice', content: '自动压缩完成' }]);
  });

  it('drops the transaction notices again when the task fails', () => {
    const h = mount();
    h.log.restore([{ role: 'notice', content: 'earlier' }]);

    expect(() =>
      h.publisher.transaction(() => {
        h.publisher.show({ role: 'notice', content: '自动压缩完成' });
        throw new Error('save rejected');
      }),
    ).toThrow('save rejected');

    // 这次压缩整体没发生：它顺带写的提示也撤掉，之前的通知还在。
    expect(h.log.compose()).toEqual([{ role: 'notice', content: 'earlier' }]);
    expect(h.save).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
  });

  it('只回滚最外层：嵌套事务里失败的内部任务不会吃掉外层的通知', () => {
    const h = mount();
    h.publisher.transaction(() => {
      h.publisher.show({ role: 'notice', content: 'outer' });
      expect(() => h.publisher.transaction(() => {
        h.publisher.show({ role: 'notice', content: 'inner' });
        throw new Error('inner failed');
      })).toThrow('inner failed');
      h.publisher.show({ role: 'notice', content: 'after inner' });
    });

    expect(h.log.compose().map((message) => message.content)).toEqual(['outer', 'after inner']);
    expect(h.save).not.toHaveBeenCalled();
  });
});
