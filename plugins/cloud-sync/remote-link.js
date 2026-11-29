import { join } from 'node:path';
import { openRemoteFrame, sealRemoteFrame } from '@packages/mica-sync/index.js';
import { digest, readRecord, saveRecord } from './remote-conversations.js';

/** One outbound HTTPS connection to the relay for a fixed pair and direction. */
export function createPeerLink({ directory, client, machineId, peerId, role, keys, receive, signal }) {
  const deviceId = role === 'device' ? machineId : peerId;
  const controllerId = role === 'controller' ? machineId : peerId;
  const seqFile = join(directory, 'sequences', `${digest(role, peerId)}.json`);
  let reserved = readRecord(seqFile, 0);
  let seq = reserved;
  let channel = null;
  let opening = null;
  let polling = null;
  let sending = Promise.resolve();
  let cursor = 0;
  let lastSeq = 0;
  let online = false;
  let generation = 0;

  function currentKeys() {
    signal.throwIfAborted();
    const value = keys();
    if (!value) throw new Error('设备配对已撤销');
    return value;
  }

  async function ensure() {
    currentKeys();
    if (channel) return channel;
    opening ??= client
      .openChannel(deviceId, role, machineId, controllerId)
      .then((result) => {
        currentKeys();
        if (result.controllerMachineId !== controllerId) throw new Error('中转通道的控制端身份不匹配');
        channel = result.channelId;
        cursor = result.cursor;
        online = result.peerOnline;
        lastSeq = 0;
        generation++;
        return channel;
      })
      .finally(() => {
        opening = null;
      });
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
      if (seq === reserved) {
        reserved += 256;
        saveRecord(seqFile, reserved);
      }
      const frame = sealRemoteFrame(currentKeys(), id, { from: role, seq: ++seq, payload });
      try {
        await client.sendFrame(id, frame);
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
    if (channel !== id) return;
    const key = currentKeys();
    if (online !== result.peerOnline) generation++;
    online = result.peerOnline;
    for (const frame of result.frames) {
      if (frame.from === role || frame.cursor <= cursor || frame.seq <= lastSeq) continue;
      const payload = openRemoteFrame(key, id, frame);
      if (!payload) continue;
      await receive(payload);
      lastSeq = frame.seq;
      cursor = frame.cursor;
    }
    cursor = Math.max(cursor, result.cursor);
  }

  function poll(waitMs = 0) {
    polling ??= read(waitMs).finally(() => {
      polling = null;
    });
    return polling;
  }

  return {
    send,
    poll,
    get online() {
      return online;
    },
    get generation() {
      return generation;
    },
  };
}
