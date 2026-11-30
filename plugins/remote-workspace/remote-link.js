import { join } from 'node:path';
import { openRemoteFrame, sealRemoteFrame } from '@packages/mica-sync/index.js';
import { digest, readRecord, saveRecord } from './remote-conversations.js';

/** A single ordered device/controller channel. Only a controller opens new channels. */
export function createPeerLink({ directory, client, machineId, peerId, role, keys, receive, signal, assertActive }) {
  const seqFile = join(directory, 'sequences', `${digest(role, peerId)}.json`);
  let reserved = readRecord(seqFile, 0);
  let seq = reserved;
  let channel = null;
  let opening = null;
  let polling = null;
  let sending = Promise.resolve();
  let cursor = 0;
  let joinedAt = 0;
  let lastSeq = 0;
  let online = false;
  let generation = 0;

  function attach(id, at, peerOnline) {
    if (id !== channel) {
      channel = id;
      joinedAt = at;
      // A controller often sends its first read request before the device sees the channel.
      // Answer that request, but never execute a command queued before this attachment.
      cursor = role === 'device' ? Math.max(0, at - 1) : at;
      lastSeq = 0;
      generation++;
    }
    if (online !== peerOnline) generation++;
    online = peerOnline;
  }

  async function ensure() {
    assertActive();
    if (channel) return channel;
    if (role === 'device') throw new Error('控制端已断开');
    opening ??= client.openChannel(peerId, role, machineId, machineId, signal).then((result) => {
      assertActive();
      if (result.controllerMachineId !== machineId) throw new Error('中转通道的控制端身份不匹配');
      attach(result.channelId, result.cursor, result.peerOnline);
      return channel;
    }).finally(() => { opening = null; });
    return opening;
  }

  function failed(error, id) {
    if (id === channel) {
      online = false;
      if (error?.status === 404 || error?.status === 410) channel = null;
    }
    throw error;
  }

  function send(payload) {
    const sent = sending.then(async () => {
      const id = await ensure();
      assertActive();
      if (id !== channel) throw new Error('通道已变更');
      if (seq === reserved) {
        reserved += 256;
        saveRecord(seqFile, reserved);
      }
      const frame = sealRemoteFrame(keys, id, { from: role, seq: ++seq, payload });
      try {
        await client.sendFrame(id, frame, signal);
      } catch (error) {
        failed(error, id);
      }
    });
    sending = sent.catch(() => {});
    return sent;
  }

  async function read(waitMs) {
    const id = await ensure();
    let result;
    try {
      result = await client.pollFrames(id, { role, since: cursor, waitMs, signal });
    } catch (error) {
      failed(error, id);
    }
    assertActive();
    if (channel !== id) return;
    if (online !== result.peerOnline) generation++;
    online = result.peerOnline;
    for (const frame of result.frames) {
      assertActive();
      if (channel !== id) return;
      if (frame.from === role || frame.cursor <= cursor || frame.seq <= lastSeq) continue;
      const payload = openRemoteFrame(keys, id, frame);
      if (!payload) continue;
      if (frame.cursor <= joinedAt && !['workspaces.get', 'conversation.get'].includes(payload.kind)) continue;
      await receive(payload);
      lastSeq = frame.seq;
      cursor = frame.cursor;
    }
    cursor = Math.max(cursor, result.cursor);
  }

  function poll(waitMs = 0) {
    polling ??= read(waitMs).finally(() => { polling = null; });
    return polling;
  }

  return {
    send, poll, attach,
    get channelId() { return channel; },
    get online() { return online; },
    get generation() { return generation; },
  };
}
