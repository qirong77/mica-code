import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listLocalSessionPresence, registerLocalSessionPresence } from './localPresence.js';

const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mica-presence-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('local session presence', () => {
  it('registers a running turn and removes it when the lease is released', () => {
    const directory = tempDirectory();
    const release = registerLocalSessionPresence({
      sessionId: 'sess-1',
      pid: 4242,
      cwd: '/repo',
      title: '改筛选',
      role: 'default',
      model: 'mock-chat',
      directory,
    });

    expect(listLocalSessionPresence({ directory, isAlive: (pid) => pid === 4242 })).toEqual([
      expect.objectContaining({
        sessionId: 'sess-1',
        pid: 4242,
        cwd: '/repo',
        title: '改筛选',
        role: 'default',
        model: 'mock-chat',
      }),
    ]);

    release();
    expect(listLocalSessionPresence({ directory, isAlive: () => true })).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('drops and removes records whose holder process is gone', () => {
    const directory = tempDirectory();
    registerLocalSessionPresence({ sessionId: 'sess-dead', pid: 4242, directory });

    expect(listLocalSessionPresence({ directory, isAlive: () => false })).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('keeps the newer registration when an older turn is released from the same session', () => {
    const directory = tempDirectory();
    const releaseFirst = registerLocalSessionPresence({ sessionId: 'sess-1', pid: 4242, directory });
    const releaseSecond = registerLocalSessionPresence({ sessionId: 'sess-1', pid: 4242, directory });

    releaseFirst();
    expect(listLocalSessionPresence({ directory, isAlive: () => true }).map((entry) => entry.sessionId)).toEqual([
      'sess-1',
    ]);

    releaseSecond();
    expect(listLocalSessionPresence({ directory, isAlive: () => true })).toEqual([]);
  });

  it('ignores unreadable or foreign files in the presence directory', () => {
    const directory = tempDirectory();
    writeFileSync(join(directory, 'broken.json'), '{ not json');
    writeFileSync(join(directory, 'other.json'), JSON.stringify({ version: 2, sessionId: 'x', pid: 1 }));
    writeFileSync(join(directory, 'ignore.txt'), 'hello');

    expect(listLocalSessionPresence({ directory, isAlive: () => true })).toEqual([]);
  });
});
