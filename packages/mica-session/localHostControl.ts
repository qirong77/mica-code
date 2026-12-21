import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';
import { sessionServiceConnection } from '@packages/mica-config/sessionServiceConfig.js';

/**
 * 本机会话宿主的私有控制通道。
 *
 * 一个正在跑轮次的 `mica app-server`（subagent 派出的子会话、终端里起的 app-server、
 * 桌面自己拉起的宿主）在 `$MICA_HOME/live/hosts/` 下发布一条 Unix socket，说的就是
 * app-server 自己的 JSONL 协议：桌面运行时连上以后把这条会话当作自己的一条 run 来驱动
 * ——实时事件、排队、停止、回答提问、插件面板全部走已有协议，不需要第二套接口。
 *
 * 通道只在**有一轮在跑**时存在：谁持有这一轮的 turn lease，谁就是这条 socket 的主人。
 * 轮次结束后宿主收起 socket，会话回到空闲；桌面下一次发送照常自己起宿主接管。这样
 * 同一时刻不会有两条进程争同一个路径，也不需要任何跨进程的注册表。
 *
 * 布局（每个会话一个「指针文件」指向一个随机命名的 socket）：
 * - `<key>.json`：`{ version: 1, socket: '<key>-<nonce>', pid, updatedAt }`
 * - `<key>-<nonce>`：真正监听的 Unix socket
 *
 * 为什么不让所有宿主共用同一个 socket 路径：libuv 关闭 pipe server 时会无条件 unlink
 * 它自己 bind 的那个路径字符串。若旧宿主关闭时新宿主已经接管了同名路径，旧宿主一关就
 * 会把新宿主的 socket 删掉。随机命名让每条发布各占一个 inode；指针文件用原子 rename
 * 切换，关闭时只在指针仍指向自己时才删除它。
 *
 * 目录权限与 `cloudLiveTurn.ts` 同一条约束：`live/hosts` 必须是当前用户私有（0700），
 * 否则不发布也不连接。socket 上不传租约凭据、不落任何会话正文（只走实时协议）。
 */
const CONTROL_DIRECTORY = ['live', 'hosts'] as const;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 800;
// 文件名要短：Unix socket 的路径上限是 104 字节，测试用的临时 MICA_HOME 路径很长。
// 8 hex（32 bit）对本机同一时刻的少量会话足够避免撞名。
const KEY_LENGTH = 8;

export type LocalHostControlPeer = {
  id: number;
  send(line: string): boolean;
  close(): void;
};

export type LocalHostControlServer = {
  /** 真正监听成功的 socket 路径；发布不了（平台/权限/路径过长）时为 null。 */
  readonly path: string | null;
  /** listen 完成（或失败）时 settle；调用方一般不用等，测试用它消除竞态。 */
  ready: Promise<void>;
  peerCount(): number;
  close(): void;
};

export type LocalHostControlConnection = {
  send(line: string): boolean;
  close(): void;
};

export type LocalHostControlHandlers = {
  onPeer?: (peer: LocalHostControlPeer) => void;
  onLine: (peer: LocalHostControlPeer, line: string) => void;
  onClose?: (peer: LocalHostControlPeer) => void;
};

type PointerFile = { version: 1; socket: string; pid: number; updatedAt: number };

function controlDirectory(create: boolean): string | null {
  if (process.platform === 'win32') return null;
  const directory = resolveMicaHomePath(...CONTROL_DIRECTORY);
  if (create) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
  }
  let stat;
  try {
    stat = lstatSync(directory);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
  if ((stat.mode & 0o077) !== 0) return null;
  return directory;
}

function sessionKey(sessionId: string): string | null {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return null;
  const { url, machineName } = sessionServiceConnection();
  return createHash('sha256')
    .update(JSON.stringify([url ?? '', machineName ?? '', id]))
    .digest('hex')
    .slice(0, KEY_LENGTH);
}

function pointerPath(directory: string, key: string): string {
  return join(directory, `${key}.json`);
}

function fits(path: string): boolean {
  // Unix socket sun_path 上限 104 字节（含结尾 NUL）。
  return Buffer.byteLength(path) <= 103;
}

function readPointer(directory: string, key: string): PointerFile | null {
  try {
    const parsed = JSON.parse(readFileSync(pointerPath(directory, key), 'utf8')) as Partial<PointerFile>;
    if (parsed?.version !== 1 || typeof parsed.socket !== 'string') return null;
    // 只接受本会话 key 下的单段文件名，绝不接受路径。
    if (!new RegExp(`^${key}-[A-Za-z0-9]+$`).test(parsed.socket)) return null;
    const socketPath = join(directory, parsed.socket);
    if (!fits(socketPath)) return null;
    return {
      version: 1,
      socket: parsed.socket,
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/** 一条会话当前发布的控制 socket 路径；没有发布（或发布不了）时为 null。 */
export function localHostControlPath(sessionId: string): string | null {
  const directory = controlDirectory(false);
  const key = sessionKey(sessionId);
  if (!directory || !key) return null;
  const pointer = readPointer(directory, key);
  return pointer ? join(directory, pointer.socket) : null;
}

/**
 * 以当前会话宿主的身份发布控制 socket。
 *
 * 用一个本次发布专属的 socket 文件名（`<key>-<nonce>`），再原子切换指针文件
 * `<key>.json` 指向它。旧宿主的 socket 文件不会被新人碰到；旧宿主关闭时只删自己的
 * socket，并且只在指针仍指向自己时才删指针。
 */
export function serveLocalHostControl(
  sessionId: string,
  handlers: LocalHostControlHandlers,
): LocalHostControlServer {
  const directory = controlDirectory(true);
  const key = sessionKey(sessionId);
  let pointer: string | null = null;
  let socketPath: string | null = null;
  let socketName = '';
  if (directory && key) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidateName = `${key}-${randomBytes(2).toString('hex')}`;
      const candidate = join(directory, candidateName);
      if (!fits(candidate)) break;
      try {
        lstatSync(candidate);
        continue; // 撞名：换一个 nonce
      } catch {
        /* 不存在：可以用 */
      }
      socketName = candidateName;
      socketPath = candidate;
      pointer = pointerPath(directory, key);
      break;
    }
  }

  const peers = new Map<Socket, LocalHostControlPeer>();
  let nextPeerId = 0;
  let closed = false;
  let server: Server | null = null;
  let settleReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    settleReady = resolve;
  });

  if (socketPath && pointer && directory) {
    try {
      const listening = createServer((socket) => {
        const peer: LocalHostControlPeer = {
          id: ++nextPeerId,
          send: (line) => writeLine(socket, line),
          close: () => socket.destroy(),
        };
        peers.set(socket, peer);
        handlers.onPeer?.(peer);
        socket.setEncoding('utf8');
        let buffer = '';
        socket.on('data', (chunk: string) => {
          buffer += chunk;
          if (buffer.length > MAX_LINE_BYTES) {
            socket.destroy();
            return;
          }
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line) handlers.onLine(peer, line);
          }
        });
        socket.on('error', () => {});
        socket.on('close', () => {
          if (peers.delete(socket)) handlers.onClose?.(peer);
        });
      });
      listening.once('error', () => {
        server = null;
        settleReady();
      });
      listening.listen(socketPath, () => {
        try {
          const payload: PointerFile = {
            version: 1,
            socket: socketName,
            pid: process.pid,
            updatedAt: Date.now(),
          };
          const temporary = `${pointer}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
          writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 });
          renameSync(temporary, pointer);
        } catch {
          // 指针写不进去等于没发布：关掉监听，按失败处理。
          try {
            listening.close();
          } catch {
            /* best effort */
          }
          server = null;
        }
        settleReady();
      });
      // 控制通道不该拖着进程不退出：进程生命周期由 stdin / 信号决定。
      listening.unref?.();
      server = listening;
    } catch {
      server = null;
      settleReady();
    }
  } else {
    settleReady();
  }

  return {
    get path() {
      return server ? socketPath : null;
    },
    ready,
    peerCount: () => peers.size,
    close() {
      if (closed) return;
      closed = true;
      for (const socket of peers.keys()) {
        try {
          socket.destroy();
        } catch {
          /* best effort */
        }
      }
      peers.clear();
      try {
        server?.close();
      } catch {
        /* best effort */
      }
      if (pointer && directory) {
        try {
          const current = JSON.parse(readFileSync(pointer, 'utf8')) as Partial<PointerFile>;
          if (current?.version === 1 && current.socket === socketName) unlinkSync(pointer);
        } catch {
          /* 已经不在了：关闭是幂等的 */
        }
      }
    },
  };
}

/** 连一条本机宿主的控制通道；没有发布、超时或连不上都返回 null（按没有控制通道处理）。 */
export function connectLocalHostControl(
  sessionId: string,
  handlers: { onLine(line: string): void; onClose(): void },
  options: { timeoutMs?: number } = {},
): Promise<LocalHostControlConnection | null> {
  const path = localHostControlPath(sessionId);
  if (!path) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let socket: Socket;
    try {
      socket = createConnection({ path });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(null);
    }, options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        send: (line) => writeLine(socket, line),
        close: () => socket.destroy(),
      });
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) handlers.onLine(line);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
        return;
      }
      handlers.onClose();
    });
  });
}

function writeLine(socket: Socket, line: string): boolean {
  if (socket.destroyed || !socket.writable) return false;
  try {
    socket.write(line.endsWith('\n') ? line : `${line}\n`);
    return true;
  } catch {
    return false;
  }
}
