import { describe, expect, it } from 'vitest';
import { formatLocalPeers } from './runPeers.js';

describe('formatLocalPeers', () => {
  const now = Date.parse('2026-12-23T10:00:00.000Z');

  it('puts the session title on the first line', () => {
    const output = formatLocalPeers(
      [
        {
          sessionId: '20261223T093930Z-vsiojw',
          pid: 80228,
          cwd: '/repo/mica-code',
          title: '清空历史按钮的 UI 不对',
          role: 'default',
          model: 'muse-ember-1.1',
          startedAt: '2026-12-23T09:39:48.644Z',
          updatedAt: '2026-12-23T09:39:48.644Z',
        },
      ],
      now,
    );

    expect(output).toContain('1. 清空历史按钮的 UI 不对 · 20261223T093930Z-vsiojw');
    expect(output).toContain('pid: 80228 · cwd: /repo/mica-code');
  });

  it('says the title is unread instead of silently omitting it', () => {
    const output = formatLocalPeers(
      [
        {
          sessionId: 'sess-1',
          pid: 111,
          startedAt: '2026-12-23T09:59:00.000Z',
          updatedAt: '2026-12-23T09:59:00.000Z',
        },
      ],
      now,
    );

    expect(output).toContain('1. (标题未读到) · sess-1');
  });
});
