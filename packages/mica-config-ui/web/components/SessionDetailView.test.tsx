import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { SESSION_CONTEXT_UPDATED_EVENT } from '../contextView.js';
import { ContextPane } from './ContextPane.js';
import { SessionDetailView } from './SessionDetailView.js';
import { SystemPromptPane } from './SystemPromptPane.js';

const setup = vi.hoisted(() => ({ effects: [] as Array<() => (() => void) | void>, read: vi.fn() }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useState: vi.fn(react.useState),
    useEffect: (effect: () => (() => void) | void) => setup.effects.push(effect),
  };
});
vi.mock('../api.js', async (original) => ({
  ...(await original<typeof import('../api.js')>()),
  readSessionDetails: setup.read,
}));

afterEach(() => {
  vi.mocked(useState).mockReset();
  setup.effects.length = 0;
  setup.read.mockReset();
  vi.unstubAllGlobals();
});

it.each([ContextPane, SystemPromptPane])('读取失败时显示共享错误条：%s', (Pane) => {
  vi.mocked(useState)
    .mockReturnValueOnce([null, vi.fn()])
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce(['读取失败', vi.fn()]);
  const html = renderToStaticMarkup(<Pane sessionId="s1" refreshToken={0} />);
  expect(html).toContain('arco-alert-error');
  expect(html).toContain('role="alert"');
  expect(html).toContain('读取失败');
});

it('刷新失败时错误条仍在页签与正文之间，保留详情页的布局类', () => {
  vi.mocked(useState)
    .mockReturnValueOnce([{}, vi.fn()])
    .mockReturnValueOnce(['conversation', vi.fn()])
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce(['刷新失败', vi.fn()]);
  const html = renderToStaticMarkup(<SessionDetailView sessionId="s1" showHead={false} />);
  expect(html).toContain('ui-alert session-detail-alert');
  expect(html).toMatch(/role="tablist".*role="alert".*刷新失败.*role="tabpanel"/s);
});

it('rereads this session after a checkpoint arriving during an in-flight read', async () => {
  const target = Object.assign(new EventTarget(), {
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  });
  vi.stubGlobal('window', target);
  const dispatch = (sessionId: string) =>
    target.dispatchEvent(new CustomEvent(SESSION_CONTEXT_UPDATED_EVENT, { detail: { sessionId } }));
  const first = Promise.withResolvers<{ updatedAt: string }>();
  setup.read.mockReturnValueOnce(first.promise).mockResolvedValue({ updatedAt: 'after' });
  renderToStaticMarkup(<SessionDetailView sessionId="s1" defaultTab="context" />);
  const cleanups = setup.effects.map((effect) => effect());
  try {
    expect(setup.read).toHaveBeenCalledExactlyOnceWith('s1');
    dispatch('s2');
    dispatch('s1');
    dispatch('s1');
    expect(setup.read).toHaveBeenCalledTimes(1);
    first.resolve({ updatedAt: 'before' });
    await first.promise;
    expect(setup.read).toHaveBeenCalledTimes(2);
    expect(setup.read).toHaveBeenLastCalledWith('s1');
    await Promise.resolve();
    dispatch('s2');
    expect(setup.read).toHaveBeenCalledTimes(2);
  } finally {
    for (const cleanup of cleanups) cleanup?.();
  }
  dispatch('s1');
  expect(setup.read).toHaveBeenCalledTimes(2);
});
