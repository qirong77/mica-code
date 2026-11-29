import { randomBytes } from 'node:crypto';

/**
 * 远程会话的中转：设备登记、通道、长轮询。
 *
 * 这一层刻意什么都不懂：帧的类型、序号、方向都只是「转交给谁」的线索，正文是
 * 客户端加密过的字符串。服务端**不保存、也无法得到**会话内容，甚至不知道这次
 * 交互是聊天、跑命令还是别的什么——它只知道「这一帧要送到通道的另一头」。
 *
 * 设备登记也只有三件事：机器 id、名字、最后在线时间。授权目录、配对码、密钥、
 * 会话正文都不经过这里——目录列表由执行端在**配对后的加密通道**里发给控制端，
 * 所以这个进程被拿下也拿不到「这台电脑上有哪些项目」。
 *
 * 与文件同步共用同一份账号隔离：账号来自请求头令牌派生出的 id，看不到就进不来。
 */

export type RemoteRole = 'device' | 'controller';

export type RemoteDevice = {
  deviceId: string;
  machineId: string;
  name: string;
  platform: string;
  lastSeenAt: number;
};

export type RemoteFrameInput = {
  seq: number;
  from: RemoteRole;
  sealed: { algorithm: string; iv: string; tag: string; ciphertext: string };
};

export type RemoteStoredFrame = RemoteFrameInput & { cursor: number };

/** 一台设备上的一条通道，给执行端枚举用（它不知道谁来找过自己，只能问 relay）。 */
export type RemoteChannelLink = {
  channelId: string;
  deviceId: string;
  /** 通道另一头的控制端机器 id；空串表示这条通道还没人认领。 */
  controllerId: string;
  cursor: number;
  peerOnline: boolean;
  lastActivity: number;
};

export type RemoteChannelOpen = {
  channelId: string;
  cursor: number;
  peerOnline: boolean;
  /** 这条通道上的控制端 id。执行端靠它知道「现在是谁在跟我说话」。 */
  controllerMachineId: string;
};

export type RemoteRelayOptions = {
  /** 通道闲置多久回收，默认 6 小时。 */
  channelTtlMs?: number;
  /** 一台设备多久没动静算离线，默认 45 秒。 */
  deviceOfflineMs?: number;
  /** 每个通道缓存多少帧，默认 400。 */
  maxFramesPerChannel?: number;
  /** 单帧密文上限（字节），默认 96 KiB。 */
  maxFrameBytes?: number;
  /** 一台设备同时保留多少条通道，默认 24；超出踢掉最久没动的那条。 */
  maxChannelsPerDevice?: number;
  now?: () => number;
};

const MAX_WAIT_MS = 25_000;
const ROLES = new Set<RemoteRole>(['device', 'controller']);

const tooLarge = (message: string) => Object.assign(new Error(message), { status: 413 });
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });
const notFound = (message: string) => Object.assign(new Error(message), { status: 404 });
const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const gone = (message: string) => Object.assign(new Error(message), { status: 410 });

export function createRemoteRelay(options: RemoteRelayOptions = {}) {
  const now = options.now ?? Date.now;
  const channelTtlMs = options.channelTtlMs ?? 6 * 60 * 60 * 1000;
  const deviceOfflineMs = options.deviceOfflineMs ?? 45_000;
  const maxFrames = options.maxFramesPerChannel ?? 400;
  const maxFrameBytes = options.maxFrameBytes ?? 96 * 1024;
  const maxChannels = options.maxChannelsPerDevice ?? 24;

  type RegisteredDevice = RemoteDevice & { registrationId?: string };
  /** accountId → deviceId → 设备。 */
  const devices = new Map<string, Map<string, RegisteredDevice>>();
  /** accountId → channelId → 通道。 */
  const channels = new Map<string, Map<string, Channel>>();

  type Waiter = {
    channelId: string;
    role: RemoteRole;
    since: number;
    resolve: (value: PollResult) => void;
    timer: NodeJS.Timeout;
    cleanup: () => void;
  };

  type PollResult = {
    frames: RemoteStoredFrame[];
    cursor: number;
    peerOnline: boolean;
    controllerMachineId: string;
  };

  type Channel = {
    channelId: string;
    deviceId: string;
    /**
     * 通道另一头的控制端。一台设备可以有多个控制端，**每个控制端一条通道**：
     * 一条通道被一方关掉或闲置不会把别人的路一起堵死，换也换不掉别人的序号。
     */
    controllerId: string;
    frames: RemoteStoredFrame[];
    cursor: number;
    lastActivity: number;
    controllerLastSeenAt: number;
    closed: boolean;
    waiters: Set<Waiter>;
  };

  function deviceMap(accountId: string): Map<string, RegisteredDevice> {
    let map = devices.get(accountId);
    if (!map) {
      map = new Map();
      devices.set(accountId, map);
    }
    return map;
  }

  function channelMap(accountId: string): Map<string, Channel> {
    let map = channels.get(accountId);
    if (!map) {
      map = new Map();
      channels.set(accountId, map);
    }
    return map;
  }

  function isOnline(device: RemoteDevice, at = now()): boolean {
    return at - device.lastSeenAt <= deviceOfflineMs;
  }

  function publicDevice(record: RegisteredDevice): RemoteDevice & { online: boolean } {
    const { registrationId: _registrationId, ...device } = record;
    return { ...device, online: isOnline(device) };
  }

  function requireChannel(accountId: string, channelId: string): Channel {
    const channel = channelMap(accountId).get(channelId);
    if (!channel) throw notFound('channel not found');
    if (channel.closed) throw gone('channel closed');
    return channel;
  }

  /**
   * 对端在不在线。
   *
   * 控制端看的是设备的心跳；执行端看的是**这条通道上的控制端**最近有没有动静——
   * 一台设备可能同时连着好几个控制端，说「有控制端在线」没有意义，画面要显示的是
   * 「跟我说话的这一台」。
   */
  function peerOnline(accountId: string, channel: Channel, role: RemoteRole): boolean {
    if (role === 'device') {
      return Boolean(channel.controllerId) && now() - channel.controllerLastSeenAt <= deviceOfflineMs;
    }
    const device = deviceMap(accountId).get(channel.deviceId);
    return Boolean(device && isOnline(device));
  }

  function deliver(channel: Channel, role: RemoteRole): RemoteStoredFrame[] {
    return channel.frames.filter((frame) => frame.from !== role);
  }

  function pollResult(accountId: string, channel: Channel, role: RemoteRole, frames: RemoteStoredFrame[]): PollResult {
    return {
      frames,
      cursor: channel.cursor,
      peerOnline: peerOnline(accountId, channel, role),
      controllerMachineId: channel.controllerId,
    };
  }

  function close(channel: Channel): void {
    channel.closed = true;
    for (const waiter of [...channel.waiters]) {
      channel.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanup();
      waiter.resolve({ frames: [], cursor: channel.cursor, peerOnline: false, controllerMachineId: '' });
    }
  }

  /** 有新帧了就唤醒挂着的读请求：长轮询的「立刻」就是这个函数。 */
  function wake(channel: Channel, accountId: string): void {
    for (const waiter of [...channel.waiters]) {
      const frames = deliver(channel, waiter.role).filter((frame) => frame.cursor > waiter.since);
      if (frames.length === 0) continue;
      channel.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanup();
      waiter.resolve(pollResult(accountId, channel, waiter.role, frames));
    }
  }

  /** 一对机器一条通道：身份就是 `(deviceId, controllerId)`，没有别的形状。 */
  function findChannel(accountId: string, deviceId: string, controllerId: string): Channel | undefined {
    for (const channel of channelMap(accountId).values()) {
      if (channel.closed || channel.deviceId !== deviceId) continue;
      if (channel.controllerId === controllerId) return channel;
    }
    return undefined;
  }

  /**
   * 建一条新通道。
   *
   * 上限不是资源问题，是**可枚举性问题**：同一空间里知道同步口令的其他人也能给这台
   * 设备开通道，无限开就等于把执行端的枚举循环拖死。所以到顶时踢掉最久没动的那条
   * ——真正在用的人下一次 open 会拿回一条新通道，密钥在他手里，不丢东西。
   */
  function createChannel(accountId: string, deviceId: string, controllerId: string): Channel {
    const map = channelMap(accountId);
    const siblings = [...map.values()].filter((channel) => !channel.closed && channel.deviceId === deviceId);
    if (siblings.length >= maxChannels) {
      const victim = [...siblings].sort((a, b) => a.lastActivity - b.lastActivity)[0];
      if (!victim) throw conflict('too many channels');
      close(victim);
      map.delete(victim.channelId);
    }
    const channel: Channel = {
      channelId: randomBytes(12).toString('hex'),
      deviceId,
      controllerId,
      frames: [],
      cursor: 0,
      lastActivity: now(),
      controllerLastSeenAt: 0,
      closed: false,
      waiters: new Set(),
    };
    map.set(channel.channelId, channel);
    return channel;
  }

  return {
    registerDevice(
      accountId: string,
      input: { machineId: string; name: string; platform: string; registrationId?: string },
    ): RemoteDevice & { online: boolean } {
      const machineId = String(input.machineId ?? '').trim();
      if (!machineId) throw badRequest('missing machineId');
      const id = machineId.slice(0, 128);
      const { registrationId } = input;
      if (registrationId !== undefined && (!registrationId.trim() || registrationId.length > 128)) {
        throw badRequest('invalid registrationId');
      }
      const map = deviceMap(accountId);
      const previous = map.get(id);
      if (previous?.registrationId && !registrationId) throw conflict('registrationId required for this device');
      const record: RegisteredDevice = {
        registrationId,
        deviceId: id,
        machineId: id,
        name: String(input.name ?? '').slice(0, 120) || id,
        platform: String(input.platform ?? '').slice(0, 40),
        lastSeenAt: now(),
      };
      map.set(id, record);
      return publicDevice(record);
    },

    touchDevice(accountId: string, deviceId: string): boolean {
      const device = deviceMap(accountId).get(deviceId);
      if (!device) return false;
      device.lastSeenAt = now();
      return true;
    },

    unregisterDevice(accountId: string, machineId: string, registrationId?: string): void {
      const map = deviceMap(accountId);
      // 旧进程的注销可能晚于新进程的登记。仅当前登记可移除它正在使用的通道。
      if (map.get(machineId)?.registrationId !== registrationId) return;
      map.delete(machineId);
      const activeChannels = channelMap(accountId);
      for (const [id, channel] of activeChannels) {
        if (channel.deviceId === machineId || channel.controllerId === machineId) {
          close(channel);
          activeChannels.delete(id);
        }
      }
    },

    listDevices(accountId: string): Array<RemoteDevice & { online: boolean }> {
      return [...deviceMap(accountId).values()]
        .map((device) => publicDevice(device))
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    },

    /**
     * 打开或加入一条通道。
     *
     * 身份是 `(deviceId, controllerId)`：一对机器一条独立通道，多个控制端可以同时
     * 连着同一台设备，谁离开都不影响别人。`controllerId` 必须给——没有它就没有
     * 「这条通道属于谁」，也就没有可以拿来做加密绑定的身份，所以是 400 而不是猜一个。
     */
    openChannel(
      accountId: string,
      input: { deviceId: string; role: RemoteRole; machineId: string; controllerId?: string },
    ): RemoteChannelOpen {
      const deviceId = String(input.deviceId ?? '').trim().slice(0, 128);
      const role = input.role;
      if (!deviceId) throw badRequest('missing deviceId');
      if (!ROLES.has(role)) throw badRequest('invalid role');
      const controllerId =
        typeof input.controllerId === 'string' ? input.controllerId.trim().slice(0, 128) : '';
      if (!controllerId) throw badRequest('missing controllerId');
      const self = String(input.machineId ?? '').trim().slice(0, 128);
      // machineId 是「谁在开这条通道」。写错它只会让两端对不上身份，早失败比晚失败好。
      if (role === 'controller' && self && self !== controllerId) {
        throw badRequest('controllerId must match machineId');
      }
      if (role === 'device' && self && self !== deviceId) {
        throw badRequest('deviceId must match machineId');
      }
      const device = deviceMap(accountId).get(deviceId);
      if (!device) throw notFound('device not registered');
      if (role === 'device') device.lastSeenAt = now();

      const channel =
        findChannel(accountId, deviceId, controllerId) ?? createChannel(accountId, deviceId, controllerId);
      if (role === 'controller') channel.controllerLastSeenAt = now();
      channel.lastActivity = now();
      return {
        channelId: channel.channelId,
        cursor: channel.cursor,
        peerOnline: peerOnline(accountId, channel, role),
        controllerMachineId: channel.controllerId,
      };
    },

    /**
     * 一台设备上现在有哪些通道。
     *
     * 执行端不知道谁会来找自己——配对请求就是「某个控制端给这台设备开了一条通道」。
     * 所以它得能枚举：没见过的控制端用待用配对码去试解，认出来的按已配对密钥读。
     * **只给连线信息**，没有目录、没有密钥、没有正文。
     */
    listChannels(accountId: string, deviceId: string): RemoteChannelLink[] {
      const id = String(deviceId ?? '').trim().slice(0, 128);
      if (!id) throw badRequest('missing deviceId');
      if (!deviceMap(accountId).has(id)) throw notFound('device not registered');
      return [...channelMap(accountId).values()]
        .filter((channel) => !channel.closed && channel.deviceId === id)
        .map((channel) => ({
          channelId: channel.channelId,
          deviceId: channel.deviceId,
          controllerId: channel.controllerId,
          cursor: channel.cursor,
          peerOnline: peerOnline(accountId, channel, 'device'),
          lastActivity: channel.lastActivity,
        }))
        .sort((a, b) => b.lastActivity - a.lastActivity);
    },

    appendFrame(accountId: string, channelId: string, frame: RemoteFrameInput): { cursor: number } {
      const channel = requireChannel(accountId, channelId);
      if (!ROLES.has(frame.from)) throw badRequest('invalid frame direction');
      if (!Number.isInteger(frame.seq) || frame.seq <= 0 || frame.seq > 1_000_000_000) {
        throw badRequest('invalid frame seq');
      }
      const sealed = frame.sealed;
      if (!sealed || typeof sealed !== 'object') throw badRequest('missing frame body');
      if (sealed.algorithm !== 'aes-256-gcm') throw badRequest('unsupported frame algorithm');
      if (typeof sealed.iv !== 'string' || !sealed.iv || sealed.iv.length > 64) throw badRequest('invalid frame iv');
      if (typeof sealed.tag !== 'string' || !sealed.tag || sealed.tag.length > 64) throw badRequest('invalid frame tag');
      if (typeof sealed.ciphertext !== 'string' || !sealed.ciphertext) throw badRequest('invalid frame body');
      // base64 的字符数 ≈ 原始字节 × 4/3：先按字符数挡，避免为一帧大包先分配内存。
      if (sealed.ciphertext.length > Math.ceil((maxFrameBytes * 4) / 3) + 16) {
        throw tooLarge('frame too large');
      }
      channel.cursor += 1;
      const stored: RemoteStoredFrame = { cursor: channel.cursor, seq: frame.seq, from: frame.from, sealed };
      channel.frames.push(stored);
      if (channel.frames.length > maxFrames) channel.frames.splice(0, channel.frames.length - maxFrames);
      channel.lastActivity = now();
      if (frame.from === 'device') {
        const device = deviceMap(accountId).get(channel.deviceId);
        if (device) device.lastSeenAt = now();
      } else {
        channel.controllerLastSeenAt = now();
      }
      wake(channel, accountId);
      return { cursor: channel.cursor };
    },

    /** 长轮询：没有新帧就挂到 `waitMs`（上限 25 秒），有帧立刻回。 */
    pollFrames(
      accountId: string,
      input: { channelId: string; since: number; role: RemoteRole; waitMs: number; signal?: AbortSignal },
    ): Promise<PollResult> {
      const channel = requireChannel(accountId, input.channelId);
      const role = input.role;
      if (!ROLES.has(role)) throw badRequest('invalid role');
      const since = Math.max(0, Math.floor(Number(input.since) || 0));
      if (role === 'device') {
        const device = deviceMap(accountId).get(channel.deviceId);
        if (device) device.lastSeenAt = now();
      } else {
        channel.controllerLastSeenAt = now();
      }
      const frames = deliver(channel, role).filter((frame) => frame.cursor > since);
      if (frames.length > 0) return Promise.resolve(pollResult(accountId, channel, role, frames));
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, Math.floor(Number(input.waitMs) || 0)));
      if (waitMs === 0) return Promise.resolve(pollResult(accountId, channel, role, []));
      return new Promise((resolve) => {
        const waiter: Waiter = {
          channelId: channel.channelId,
          role,
          since,
          resolve,
          timer: setTimeout(() => {
            channel.waiters.delete(waiter);
            waiter.cleanup();
            resolve(pollResult(accountId, channel, role, []));
          }, waitMs),
          cleanup: () => {},
        };
        waiter.timer.unref?.();
        if (input.signal) {
          const onAbort = () => {
            channel.waiters.delete(waiter);
            clearTimeout(waiter.timer);
            resolve(pollResult(accountId, channel, role, []));
          };
          if (input.signal.aborted) {
            clearTimeout(waiter.timer);
            resolve(pollResult(accountId, channel, role, []));
            return;
          }
          input.signal.addEventListener('abort', onAbort, { once: true });
          waiter.cleanup = () => input.signal?.removeEventListener('abort', onAbort);
        }
        channel.waiters.add(waiter);
      });
    },

    closeChannel(accountId: string, channelId: string): void {
      const channel = channelMap(accountId).get(channelId);
      if (!channel) return;
      close(channel);
    },

    /** 定时清理：闲置通道与长期离线的设备记录。 */
    sweep(at = now()): number {
      let removed = 0;
      for (const map of channels.values()) {
        for (const [id, channel] of map) {
          if (at - channel.lastActivity > channelTtlMs) {
            close(channel);
            map.delete(id);
            removed += 1;
          }
        }
      }
      for (const map of devices.values()) {
        for (const [id, device] of map) {
          // 设备记录留一周：换机器时旧设备还要能出现在列表里。
          if (at - device.lastSeenAt > 7 * 24 * 60 * 60 * 1000) map.delete(id);
        }
      }
      return removed;
    },
  };
}

export type RemoteRelay = ReturnType<typeof createRemoteRelay>;

export function parseRemoteFrameInput(value: unknown): RemoteFrameInput | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const sealed = raw.sealed;
  if (!sealed || typeof sealed !== 'object') return null;
  const envelope = sealed as Record<string, unknown>;
  const from = raw.from;
  if (from !== 'device' && from !== 'controller') return null;
  if (typeof raw.seq !== 'number') return null;
  if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string') return null;
  if (typeof envelope.ciphertext !== 'string') return null;
  return {
    seq: raw.seq,
    from,
    sealed: {
      algorithm: typeof envelope.algorithm === 'string' ? envelope.algorithm : '',
      iv: envelope.iv,
      tag: envelope.tag,
      ciphertext: envelope.ciphertext,
    },
  };
}
