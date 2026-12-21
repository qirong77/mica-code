import { describe, expect, it } from 'vitest';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  connectLocalHostControl,
  localHostControlPath,
  serveLocalHostControl,
} from './localHostControl.js';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';

function freshSessionId(): string {
  return `test-${randomUUID()}`;
}

describe('localHostControl', () => {
  it('发布并连接同一会话的控制 socket（双向 JSONL）', async () => {
    const sessionId = freshSessionId();
    const server = serveLocalHostControl(sessionId, {
      onLine: (peer, line) => {
        peer.send(`echo:${line}`);
      },
    });
    await server.ready;
    expect(server.path).toBeTruthy();
    expect(server.path).toBe(localHostControlPath(sessionId));
    const directory = resolveMicaHomePath('live', 'hosts');
    expect(statSync(directory).mode & 0o077).toBe(0);

    const received: string[] = [];
    let closed = false;
    const connection = await connectLocalHostControl(sessionId, {
      onLine: (line) => received.push(line),
      onClose: () => {
        closed = true;
      },
    });
    expect(connection).not.toBeNull();
    expect(connection!.send('hello')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toEqual(['echo:hello']);
    expect(server.peerCount()).toBe(1);

    connection!.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
    expect(server.peerCount()).toBe(0);

    server.close();
    // 关闭后指针与 socket 都收走了：连接失败返回 null，不抛错。
    expect(localHostControlPath(sessionId)).toBeNull();
    await expect(
      connectLocalHostControl(sessionId, { onLine: () => {}, onClose: () => {} }, { timeoutMs: 200 }),
    ).resolves.toBeNull();
  });

  it('没有发布控制通道时连接很快返回 null', async () => {
    const sessionId = freshSessionId();
    await expect(
      connectLocalHostControl(sessionId, { onLine: () => {}, onClose: () => {} }, { timeoutMs: 200 }),
    ).resolves.toBeNull();
  });

  it('后来者接管指针后，旧宿主关闭不影响新宿主的连接', async () => {
    const sessionId = freshSessionId();
    const first = serveLocalHostControl(sessionId, { onLine: () => {} });
    await first.ready;
    const received: string[] = [];
    const second = serveLocalHostControl(sessionId, {
      onLine: (peer, line) => peer.send(`second:${line}`),
    });
    await second.ready;
    expect(second.path).toBeTruthy();
    expect(second.path).not.toBe(first.path);
    // 指针已经指向新宿主；旧宿主关闭只收走自己那份 socket，不能删掉新宿主的。
    first.close();
    const connection = await connectLocalHostControl(sessionId, {
      onLine: (line) => received.push(line),
      onClose: () => {},
    });
    expect(connection).not.toBeNull();
    connection!.send('ping');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toEqual(['second:ping']);
    connection!.close();
    second.close();
    expect(localHostControlPath(sessionId)).toBeNull();
  });

  it('指针里的 socket 名不是本会话的单段文件名时不接受', async () => {
    const sessionId = freshSessionId();
    const server = serveLocalHostControl(sessionId, { onLine: () => {} });
    await server.ready;
    const path = server.path!;
    const directory = resolveMicaHomePath('live', 'hosts');
    const pointer = readFileSync(join(directory, `${path.split('/').at(-1)!.split('-')[0]}.json`), 'utf8');
    server.close();
    const parsed = JSON.parse(pointer) as { socket: string };
    const pointerFile = join(directory, `${parsed.socket.split('-')[0]}.json`);
    // 试图用 `../` 跳出去，或指到别的会话的 key：都不能被当作有效指针。
    writeFileSync(pointerFile, JSON.stringify({ ...parsed, socket: '../evil' }))
    expect(localHostControlPath(sessionId)).toBeNull();
    writeFileSync(pointerFile, JSON.stringify({ ...parsed, socket: `otherkey-1234` }))
    expect(localHostControlPath(sessionId)).toBeNull();
  });
});
