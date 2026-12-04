import { describe, expect, it, vi } from 'vitest';
import type { MicaAskSnapshot } from '@packages/mica-runtime/index.js';
import { createPluginAskBroker } from './PluginAskBroker.js';

/** 最后一次推给客户端的那张卡片；`null` 表示已经收掉了。 */
const latest = (notifications: MicaAskSnapshot[]) => notifications.at(-1)?.ask ?? null;

function createHarness(overrides: Partial<Parameters<typeof createPluginAskBroker>[0]> = {}) {
  const notifications: MicaAskSnapshot[] = [];
  const marks: (string | null)[] = [];
  const host = createPluginAskBroker({
    notify: (snapshot) => notifications.push(snapshot),
    markWaiting: (summary) => marks.push(summary),
    threadId: () => 'thread-1',
    ...overrides,
  });
  return { host, notifications, marks };
}

const question = {
  title: '先做哪个入口？',
  options: [
    { id: 'a', label: '方案 A' },
    { id: 'b', label: '方案 B' },
  ],
  summary: '等你选入口',
};

describe('createPluginAskBroker', () => {
  it('publishes the question, keeps it as pending, and clears both signals on answer', async () => {
    const { host, notifications, marks } = createHarness();
    const pending = host.forPlugin('ask').request(question);

    expect(latest(notifications)).toMatchObject({ pluginId: 'ask', summary: '等你选入口' });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].ask?.options.map((option) => option.id)).toEqual(['a', 'b']);
    // 选项上的 prompt / command 是插件自己的事，不该被推到界面上。
    expect(notifications[0].ask?.options[0]).not.toHaveProperty('prompt');
    expect(marks).toEqual(['等你选入口']);

    const askId = latest(notifications)!.id;
    expect(host.answer({ askId, optionIds: ['b'] })).toEqual({ ok: true });
    await expect(pending).resolves.toEqual({
      optionIds: ['b'],
      cancelled: false,
      reason: 'answered',
    });

    expect(latest(notifications)).toBeNull();
    // 侧栏信号也要跟着撤掉，否则那一行会一直亮着。
    expect(marks).toEqual(['等你选入口', null]);
  });

  it('rejects an answer whose askId no longer matches', async () => {
    const { host, notifications } = createHarness();
    const pending = host.forPlugin('ask').request(question);
    expect(host.answer({ askId: 'ask_stale', optionIds: ['a'] })).toEqual({
      ok: false,
      error: '回答的不是当前这个问题',
    });
    host.answer({ askId: latest(notifications)!.id, optionIds: ['a'] });
    await pending;
  });

  it('times out into a cancelled answer instead of hanging the turn', async () => {
    const { host, marks, notifications } = createHarness();
    const answer = await host.forPlugin('ask').request({ ...question, timeoutMs: 1000 });
    expect(answer).toEqual({ optionIds: [], cancelled: true, reason: 'timeout' });
    expect(latest(notifications)).toBeNull();
    expect(marks).toEqual(['等你选入口', null]);
  }, 5000);

  it('pauses the real timeout while the user is typing', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const { host, notifications } = createHarness();
      const pending = host.forPlugin('ask').request({ ...question, timeoutMs: 1000 });
      const askId = latest(notifications)!.id;

      vi.advanceTimersByTime(200);
      expect(host.activity({ askId, active: true })).toEqual({ ok: true });
      expect(latest(notifications)).toMatchObject({ timeoutRemainingMs: 800, timeoutPaused: true });

      vi.advanceTimersByTime(5000);
      expect(latest(notifications)).toMatchObject({ timeoutRemainingMs: 800, timeoutPaused: true });

      expect(host.activity({ askId, active: false })).toEqual({ ok: true });
      expect(latest(notifications)).toMatchObject({ timeoutRemainingMs: 800, timeoutPaused: false });
      vi.advanceTimersByTime(799);
      expect(latest(notifications)).not.toBeNull();
      vi.advanceTimersByTime(1);
      await expect(pending).resolves.toEqual({ optionIds: [], cancelled: true, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts when the tool is cancelled, without waiting for the timeout', async () => {
    const { host, marks } = createHarness();
    const controller = new AbortController();
    const pending = host.forPlugin('ask').request(question, { signal: controller.signal });
    controller.abort();
    await expect(pending).resolves.toEqual({ optionIds: [], cancelled: true, reason: 'aborted' });
    expect(marks).toEqual(['等你选入口', null]);
  });

  it('asks one question at a time', async () => {
    const { host, notifications } = createHarness();
    const first = host.forPlugin('ask').request(question);
    expect(() => host.forPlugin('ask').request(question)).toThrow(/一次只能问一个/);
    host.answer({ askId: latest(notifications)!.id, optionIds: ['a'] });
    await first;
  });

  it('settles a pending question when the host goes away', async () => {
    const { host, notifications } = createHarness();
    const pending = host.forPlugin('ask').request(question);
    host.dispose();
    await expect(pending).resolves.toEqual({ optionIds: [], cancelled: true, reason: 'aborted' });
    expect(latest(notifications)).toBeNull();
  });

  it('posts without holding the caller, and settles later when answered', async () => {
    const { host, notifications, marks } = createHarness();
    // 关键点：post() 是同步返回的——调用方（比如定时检查）不会因为没人点而卡住。
    const handle = host.forPlugin('session-compact').post(question);
    expect(handle.id).toBe(latest(notifications)!.id);
    expect(latest(notifications)!.passive).toBe(true);
    // 侧栏那行用 summary（短的），没有才退回 title
    expect(marks.at(-1)).toBe('等你选入口');

    host.answer({ askId: handle.id, optionIds: ['a'] });
    await expect(handle.answered).resolves.toMatchObject({ optionIds: ['a'], cancelled: false });
    expect(latest(notifications)).toBeNull();
  });

  it('drops a posted question when the plugin changes its mind', async () => {
    const { host, notifications } = createHarness();
    const handle = host.forPlugin('session-compact').post(question);
    handle.dismiss();
    await expect(handle.answered).resolves.toMatchObject({ cancelled: true, reason: 'cancelled' });
    expect(latest(notifications)).toBeNull();
  });

  it('lets a blocking question take the slot from a posted one', async () => {
    const { host, notifications } = createHarness();
    const posted = host.forPlugin('session-compact').post(question);
    // 被动那条没人等，被顶掉不损失任何东西；真在等的那条优先。
    const blocking = host.forPlugin('ask').request({ ...question, title: '工具要问的' });
    expect(latest(notifications)?.title).toBe('工具要问的');
    expect(latest(notifications)?.passive).toBeFalsy();
    await expect(posted.answered).resolves.toMatchObject({ cancelled: true, reason: 'cancelled' });
    host.dispose();
    await expect(blocking).resolves.toMatchObject({ cancelled: true, reason: 'aborted' });
  });

  it('treats a dismiss from the page as cancelled, not as an empty choice', async () => {
    const { host, notifications } = createHarness();
    const pending = host.forPlugin('ask').request(question);
    expect(host.answer({ askId: latest(notifications)!.id, cancelled: true })).toEqual({ ok: true });
    await expect(pending).resolves.toEqual({
      optionIds: [],
      cancelled: true,
      reason: 'cancelled',
    });
  });

  // 收尾那一步要通知宿主（清侧栏标记、推空卡片），但它们是等待方之外的东西：写会话快照
  // 失败、管道已断都会抛。抛出去就等于没人叫醒工具，这一轮永远卡在 await 上。
  it('still answers the tool when clearing the host signals throws', async () => {
    const notifications: MicaAskSnapshot[] = [];
    let failClear = false;
    const host = createPluginAskBroker({
      notify: (snapshot) => notifications.push(snapshot),
      markWaiting: (summary) => {
        if (summary === null && failClear) throw new Error('session store is read-only');
      },
      threadId: () => 'thread-1',
    });
    const pending = host.forPlugin('ask').request(question);
    failClear = true;
    host.answer({ askId: latest(notifications)!.id, optionIds: ['a'] });
    await expect(pending).resolves.toMatchObject({ optionIds: ['a'], cancelled: false });
  });

  it('rolls back the slot when the host cannot show the question', async () => {
    const notifications: MicaAskSnapshot[] = [];
    const host = createPluginAskBroker({
      notify: (snapshot) => notifications.push(snapshot),
      markWaiting: () => {
        throw new Error('session store is read-only');
      },
      threadId: () => 'thread-1',
    });
    expect(() => host.forPlugin('ask').request(question)).toThrow(/read-only/);
    // 槽位退回去了：下一次提问不该撞上「一次只能问一个」。
    expect(latest(notifications)).toBeNull();
  });
});
