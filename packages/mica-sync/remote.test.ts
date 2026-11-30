import { describe, expect, it } from 'vitest';
import { deriveSpaceKeys } from './crypto.js';
import {
  createRemoteInbox,
  createRemoteClient,
  deriveWorkspaceKeys,
  openRemoteFrame,
  remoteFrameKey,
  sealRemoteFrame,
  type RemoteStoredFrame,
} from './remote.js';

/**
 * 加密帧的边界。
 *
 * 这几条是整条链路唯一的安全断言：通道之间不能互换、序号不能重放、换个口令
 * 就解不开。它们坏掉时不会报错，只会「安静地执行了别人的话」——所以必须测。
 */
describe('remote frames', () => {
  const keys = deriveSpaceKeys('remote-frame-passphrase', 'default');
  const target = { conversationId: 'chat-1', cwd: '/tmp/work', syncId: 'view-1' };

  it('binds workspace frames to the client-only key, account and ordered machine IDs', () => {
    const channel = deriveWorkspaceKeys(keys.encryptionKey, keys.accountId, 'home', 'office');
    const frame = sealRemoteFrame(channel, 'relay', { seq: 1, from: 'controller', payload: { kind: 'workspaces.get', queryId: 'q' } });
    expect(openRemoteFrame(channel, 'relay', frame)?.kind).toBe('workspaces.get');
    for (const wrong of [
      keys,
      deriveWorkspaceKeys(Buffer.from(keys.token, 'hex'), keys.accountId, 'home', 'office'),
      deriveWorkspaceKeys(keys.encryptionKey, 'other-account', 'home', 'office'),
      deriveWorkspaceKeys(keys.encryptionKey, keys.accountId, 'office', 'home'),
      deriveWorkspaceKeys(keys.encryptionKey, keys.accountId, 'home', 'other-controller'),
    ]) expect(openRemoteFrame(wrong, 'relay', frame)).toBeNull();
  });

  it('同一把密钥能来回', () => {
    const frame = sealRemoteFrame(keys, 'channel-a', {
      seq: 3,
      from: 'controller',
      payload: { ...target, kind: 'turn.start', requestId: 'r1', number: 1, text: '整理一下提交说明' },
    });
    const payload = openRemoteFrame(keys, 'channel-a', frame);
    expect(payload).toMatchObject({ kind: 'turn.start', requestId: 'r1', text: '整理一下提交说明' });
  });

  it('把帧搬到另一个通道就解不开', () => {
    const frame = sealRemoteFrame(keys, 'channel-a', {
      seq: 1,
      from: 'controller',
      payload: { ...target, kind: 'turn.abort', requestId: 'r1' },
    });
    expect(openRemoteFrame(keys, 'channel-b', frame)).toBeNull();
  });

  it('改序号（重放成新帧）就解不开', () => {
    const frame = sealRemoteFrame(keys, 'channel-a', {
      seq: 4,
      from: 'controller',
      payload: { ...target, kind: 'turn.abort', requestId: 'r1' },
    });
    expect(openRemoteFrame(keys, 'channel-a', { ...frame, seq: 5 })).toBeNull();
  });

  it('换个口令的密钥解不开', () => {
    const other = deriveSpaceKeys('a-completely-different-passphrase', 'default');
    const frame = sealRemoteFrame(keys, 'channel-a', {
      seq: 1,
      from: 'device',
      payload: { ...target, kind: 'conversation.state', sessionId: 's1', title: '会话', turn: null, ask: null, events: [] },
    });
    expect(openRemoteFrame(other, 'channel-a', frame)).toBeNull();
  });

  it('AAD 把通道、方向、序号三件事都钉住', () => {
    expect(remoteFrameKey('c1', 'device', 1)).not.toBe(remoteFrameKey('c1', 'controller', 1));
    expect(remoteFrameKey('c1', 'device', 1)).not.toBe(remoteFrameKey('c1', 'device', 2));
    expect(remoteFrameKey('c1', 'device', 1)).not.toBe(remoteFrameKey('c2', 'device', 1));
  });

  it('接收端按游标去重：重复投递的帧只交一次', () => {
    const frame = sealRemoteFrame(keys, 'channel-a', {
      seq: 1,
      from: 'device',
      payload: { ...target, kind: 'conversation.state', sessionId: 's1', title: '会话', turn: null, ask: null, events: [] },
    });
    const stored: RemoteStoredFrame = { ...frame, cursor: 7 };
    const inbox = createRemoteInbox(keys, 'channel-a');
    expect(inbox.read([stored])).toHaveLength(1);
    expect(inbox.read([stored])).toHaveLength(0);
  });

  it('解不开的帧被丢掉并计数，不影响后面的帧', () => {
    const good = sealRemoteFrame(keys, 'channel-a', {
      seq: 2,
      from: 'device',
      payload: { ...target, kind: 'conversation.state', sessionId: 's1', title: '会话', turn: null, ask: null, events: [] },
    });
    const inbox = createRemoteInbox(keys, 'channel-a');
    const out = inbox.read([
      { seq: 1, from: 'device', sealed: { algorithm: 'aes-256-gcm', iv: 'aXY=', tag: 'dGFn', ciphertext: 'AAAA' }, cursor: 1 },
      { ...good, cursor: 2 },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.cursor).toBe(2);
    expect(inbox.droppedFrames).toBe(1);
  });
});

/** 中转没回音时，用户该读到「等了多久」，而不是 `fetch` 的那句英文。 */
describe('relay 的等待预算', () => {
  it('整轮预算用完时给一句能读懂的话，并标明是哪一次请求', async () => {
    const client = createRemoteClient({
      serverUrl: 'https://sync.test/mica-sync-api',
      token: 't',
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('This operation was aborted', 'AbortError')),
          );
        }),
    });
    await expect(client.listChannels('machine-a')).rejects.toMatchObject({
      name: 'TimeoutError',
      status: 504,
      message: '中转服务器 20 毫秒未响应（GET /v1/remote/channels）',
    });
  });
});
