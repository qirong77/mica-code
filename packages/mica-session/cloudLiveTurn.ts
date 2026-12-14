import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';
import { sessionServiceConnection } from '@packages/mica-config/sessionServiceConfig.js';
import type { LiveTurnDisplay } from './liveTurn.js';

const MAX_BYTES = 512 * 1024;
type Frame = { turn: string; sequence: number; preview: LiveTurnDisplay };

// The socket is just a rendezvous for processes sharing a private home and service.
// Neither the lease credentials nor any conversation data go into the filesystem.
function channel(sessionId: string, create: boolean): string | null {
  if (process.platform === 'win32') return null;
  const directory = resolveMicaHomePath('live');
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return null;
  const { url, machineName } = sessionServiceConnection();
  const key = createHash('sha256').update(JSON.stringify([url, machineName, sessionId])).digest('hex');
  const path = join(directory, key.slice(0, 24));
  return Buffer.byteLength(path) <= 103 ? path : null;
}

/** Only a cloud turn writer can open this channel. A reader receives one immutable display frame. */
export function createCloudLivePublisher(sessionId: string, turn: string, held: () => boolean) {
  let sequence = 0;
  let frame: Frame | undefined;
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    const data = frame && held() ? JSON.stringify(frame) : '';
    socket.end(Buffer.byteLength(data) <= MAX_BYTES ? data : '');
  });
  server.on('error', () => server.close());
  try {
    const path = channel(sessionId, true);
    if (path) {
      // The service granted this writer exclusive ownership. A crash can leave a socket inode.
      if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
      server.listen(path).unref();
    }
  } catch {
    // Display is optional. Keep the turn and all remote checkpoints independent of local IPC.
  }
  return {
    publish(preview: LiveTurnDisplay) {
      frame = { turn, sequence: ++sequence, preview };
    },
    close() {
      frame = undefined;
      server.close();
    },
  };
}

export async function readCloudLiveTurn(sessionId: string): Promise<Frame | null> {
  try {
    const path = channel(sessionId, false);
    if (!path) return null;
    const socket = createConnection(path);
    socket.setTimeout(500, () => socket.destroy());
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of socket) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) return null;
      chunks.push(chunk);
    }
    if (!bytes) return null;
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Frame;
    return typeof value?.turn === 'string' && Number.isSafeInteger(value.sequence) &&
      Number.isSafeInteger(value.preview?.savedRevision) && Array.isArray(value.preview.activity)
      ? value : null;
  } catch {
    return null;
  }
}
