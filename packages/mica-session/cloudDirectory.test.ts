import { describe, expect, it } from 'vitest';
import { createCloudDirectory } from './cloudDirectory.js';

type Row = { id: string; updatedAt: number; running?: boolean; awaiting?: boolean };

describe('createCloudDirectory', () => {
  it('merges running and awaiting ids from a delta and drops both when the turn releases', async () => {
    const pages = [
      {
        version: 'v1',
        sessions: [
          { id: 'a', updatedAt: 3 },
          { id: 'b', updatedAt: 2 },
        ] as Row[],
      },
      {
        version: 'v2',
        delta: true,
        baseVersion: 'v1',
        sessions: [] as Row[],
        removed: [],
        runningIds: ['a', 'b'],
        awaitingIds: ['a'],
      },
      {
        version: 'v3',
        delta: true,
        baseVersion: 'v2',
        sessions: [{ id: 'a', updatedAt: 4, awaiting: true }, { id: 'b', updatedAt: 2 }] as Row[],
        removed: [],
        runningIds: ['a', 'b'],
        awaitingIds: [],
      },
      {
        version: 'v4',
        delta: true,
        baseVersion: 'v3',
        sessions: [] as Row[],
        removed: [],
        runningIds: [],
        awaitingIds: [],
      },
    ];
    let index = 0;
    const directory = createCloudDirectory(async () => pages[index++] as never);

    const first = await directory();
    expect(first.sessions).toEqual([
      { id: 'a', updatedAt: 3 },
      { id: 'b', updatedAt: 2 },
    ]);

    const asked = await directory();
    expect(asked.sessions).toEqual([
      { id: 'a', updatedAt: 3, running: true, awaiting: true },
      { id: 'b', updatedAt: 2, running: true },
    ]);

    const answered = await directory();
    expect(answered.sessions).toEqual([
      { id: 'a', updatedAt: 4, running: true },
      { id: 'b', updatedAt: 2, running: true },
    ]);

    const released = await directory();
    expect(released.sessions).toEqual([
      { id: 'a', updatedAt: 4 },
      { id: 'b', updatedAt: 2 },
    ]);
  });

  it('keeps the baseline when a delta reports the same running and awaiting state', async () => {
    const pages = [
      {
        version: 'v1',
        sessions: [{ id: 'a', updatedAt: 1, running: true, awaiting: true }] as Row[],
      },
      {
        version: 'v2',
        delta: true,
        baseVersion: 'v1',
        sessions: [] as Row[],
        removed: [],
        runningIds: ['a'],
        awaitingIds: ['a'],
      },
    ];
    let index = 0;
    const directory = createCloudDirectory(async () => pages[index++] as never);
    const first = await directory();
    const second = await directory();
    expect(second.sessions).toBe(first.sessions);
    expect(second.sessions).toEqual([{ id: 'a', updatedAt: 1, running: true, awaiting: true }]);
  });
});
