import { openDocument, sealDocument, type SealedDocument } from './crypto.js';
import type { MicaAskPending } from '@packages/mica-runtime/codexProtocol.js';

/**
 * 远程会话通道：两台机器借同步服务互相转交消息。
 *
 * 与「同步文件」的区别只有一点——**没有任何一方需要开端口**。两边的机器都主动
 * 连到同一个同步服务：执行端（家里那台）持续问「有我该跑的吗」，控制端（公司那
 * 台）把一句话投进同一个通道，再把执行端吐出来的事件读走。relay 从头到尾只做两
 * 件事：给帧编号、按方向投递。
 *
 * 三条不变量：
 * 1. 通道里只放密文。AAD 绑定 `通道 / 方向 / 序号`，relay 把帧搬到别的通道或重放
 *    旧序号，解密就会失败——它无法「替」某一方说一句话。
 * 2. 没有文件上传。所有内容都是一次 JSON 请求里的字符串，执行端的工具调用发生在
 *    它自己的机器上，不经过 relay。
 * 3. 执行端按已配对的控制端、授权目录和会话绑定核对请求。菜单只传固定的动作 ID。
 */

export const REMOTE_PROTOCOL_VERSION = 1;

/** 帧的方向。relay 只按它投递，不解析内容。 */
export type RemoteRole = 'device' | 'controller';

type ConversationTarget = { conversationId: string; cwd: string; syncId: string };
type RemoteTurn = { requestId: string; number: number; status: 'running' | 'ok' | 'error' | 'aborted'; error?: string };
export type RemoteWorkspaceAction = 'commit' | 'compact-quick' | 'compact-model' | 'compact-handoff';
export type RemoteActionRequest = {
  requestId: string;
  number: number;
  action: RemoteWorkspaceAction;
  sessionId: string;
};
export type RemoteActionReceipt = RemoteActionRequest & {
  status: 'running' | 'ok' | 'skipped' | 'error' | 'uncertain';
  message?: string;
};

/** 配对后使用的加密消息。syncId 标识当前订阅，轮次序号由执行端持久化确认。 */
export type RemotePayload =
  | { kind: 'workspaces.get'; queryId: string }
  | { kind: 'workspaces.list'; queryId: string; workspaces: string[]; sessions: { sessionId: string; cwd: string; title: string; updatedAt: string }[] }
  | (ConversationTarget & { kind: 'conversation.get'; sessionId?: string })
  | (ConversationTarget & {
      kind: 'conversation.state';
      sessionId: string;
      title: string;
      turn: RemoteTurn | null;
      ask: MicaAskPending | null;
      events: unknown[];
      actions?: RemoteWorkspaceAction[];
      operation?: RemoteActionReceipt | null;
      maintenance?: string | null;
    })
  | (ConversationTarget & { kind: 'conversation.error'; message: string; rejectedRequestId?: string; rejectedActionId?: string })
  | (ConversationTarget & RemoteActionRequest & { kind: 'action.run' })
  | (ConversationTarget & { kind: 'turn.start'; requestId: string; number: number; text: string })
  | (ConversationTarget & { kind: 'turn.cancel'; requestId: string; number: number })
  | (ConversationTarget & { kind: 'turn.abort'; requestId: string })
  | (ConversationTarget & { kind: 'ask.answer'; requestId: string; askId: string; optionIds: string[]; custom?: string; cancelled?: boolean })
  | (ConversationTarget & { kind: 'ask.activity'; requestId: string; askId: string; editing: boolean });

export type RemoteFrame = {
  /** 发送方单调递增，接收方按它去重并判缺口。 */
  seq: number;
  from: RemoteRole;
  sealed: SealedDocument;
};

export type RemoteDeviceRecord = {
  deviceId: string;
  machineId: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeenAt: number;
};

/** 一条通道的元信息。`controllerId` 是通道另一头的控制端机器 id。 */
export type RemoteChannelLink = {
  channelId: string;
  deviceId: string;
  controllerId: string;
  cursor: number;
  peerOnline: boolean;
  lastActivity: number;
};

export type RemoteChannelOpen = {
  channelId: string;
  cursor: number;
  peerOnline: boolean;
  /** 这条通道上的控制端 id；执行端靠它知道现在是谁在跟自己说话。 */
  controllerMachineId: string;
};

export type RemotePollResult = {
  frames: RemoteStoredFrame[];
  cursor: number;
  peerOnline: boolean;
  controllerMachineId: string;
};

/** relay 对外的一帧：只多一个游标，内容仍是密文。 */
export type RemoteStoredFrame = RemoteFrame & { cursor: number };

export const REMOTE_LIMITS = {
  /** 一句请求的上限。够写一大段需求，又不至于让一次请求变成文件传输。 */
  maxTextChars: 8_000,
  /** 单帧 JSON 上限（加密后）。事件里带工具输出，留得比请求宽。 */
  maxFrameBytes: 96 * 1024,
  /** 通道缓存多少帧；超出丢最旧的，控制端重连只补最近这些。 */
  maxFramesPerChannel: 400,
  /** 执行端 45 秒没心跳就算离线。 */
  deviceOfflineMs: 45_000,
} as const;

/**
 * 一帧的 AAD。两端必须算出同一个值：它把「这次是谁在第几号说的」钉死，
 * relay 既不能把控制端的话当成执行端的话，也不能把旧帧当新帧重放。
 */
export function remoteFrameKey(channelId: string, from: RemoteRole, seq: number): string {
  return `mica-remote-v1:${channelId}:${from}:${seq}`;
}

/**
 * 通道加密只要一把 32 字节的对称密钥。
 *
 * 同步口令派生出的 `SyncSpaceKeys` 满足它，配对后 `keysFor()` 给出的那对密钥也满足
 * 它——帧的封装不该关心这把钥匙是从口令来的还是从邀请码来的。
 */
export type RemoteKeyMaterial = { encryptionKey: Buffer };

export function sealRemoteFrame(
  keys: RemoteKeyMaterial,
  channelId: string,
  frame: { seq: number; from: RemoteRole; payload: RemotePayload },
): RemoteFrame {
  const plaintext = Buffer.from(JSON.stringify(frame.payload), 'utf8');
  return {
    seq: frame.seq,
    from: frame.from,
    sealed: sealDocument(plaintext, keys.encryptionKey, remoteFrameKey(channelId, frame.from, frame.seq)),
  };
}

/** 解不开就返回 null：坏了、被搬过、被重放，都按同一种方式处理（丢弃并计数）。 */
export function openRemoteFrame(
  keys: RemoteKeyMaterial,
  channelId: string,
  frame: { seq: number; from: RemoteRole; sealed: SealedDocument },
): RemotePayload | null {
  try {
    const plaintext = openDocument(frame.sealed, keys.encryptionKey, remoteFrameKey(channelId, frame.from, frame.seq));
    const parsed = JSON.parse(plaintext.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const kind = (parsed as { kind?: unknown }).kind;
    if (typeof kind !== 'string') return null;
    return parsed as RemotePayload;
  } catch {
    return null;
  }
}

export class RemoteHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'RemoteHttpError';
  }
}

export type RemoteClientOptions = {
  serverUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/**
 * relay 的 HTTP 契约。只有六个动作，和同步那六个一样：注册、列表、开通道、
 * 枚举通道、投一帧、读帧。读帧是长轮询——没有消息时挂住，有消息立刻回。
 */
export function createRemoteClient(options: RemoteClientOptions) {
  const base = options.serverUrl.replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(
    path: string,
    init: RequestInit = {},
    timeout = timeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const response = await doFetch(`${base}${path}`, {
        ...init,
        signal: combined,
        headers: {
          accept: 'application/json',
          'x-mica-sync-token': options.token,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
      const text = await response.text();
      const payload = text ? (JSON.parse(text) as unknown) : {};
      if (!response.ok) {
        const message =
          typeof (payload as { error?: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : `HTTP ${response.status}`;
        throw new RemoteHttpError(response.status, message, payload);
      }
      return payload as T;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async registerDevice(input: {
      machineId: string;
      name: string;
      platform: string;
    }): Promise<RemoteDeviceRecord> {
      const payload = await call<{ device: RemoteDeviceRecord }>('/v1/remote/devices', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return payload.device;
    },
    async listDevices(): Promise<RemoteDeviceRecord[]> {
      const payload = await call<{ devices: RemoteDeviceRecord[] }>('/v1/remote/devices');
      return payload.devices ?? [];
    },
    /**
     * 打开或加入一条通道。
     *
     * 身份是 `(deviceId, controllerId)`：一对机器一条通道。执行端按已配对的控制端
     * 逐个打开（`openChannel(自己, 'device', 自己, 对方)`），控制端打开自己那一侧
     * （`openChannel(对方, 'controller', 自己, 自己)`）；多个控制端互不影响。
     */
    async openChannel(
      deviceId: string,
      role: RemoteRole,
      machineId: string,
      controllerId: string,
    ): Promise<RemoteChannelOpen> {
      return call<RemoteChannelOpen>('/v1/remote/channels', {
        method: 'POST',
        body: JSON.stringify({ deviceId, role, machineId, controllerId }),
      });
    },
    /** 执行端枚举连过自己的通道（配对前只能靠这个发现请求）。 */
    async listChannels(deviceId: string): Promise<RemoteChannelLink[]> {
      const query = new URLSearchParams({ deviceId });
      const payload = await call<{ channels: RemoteChannelLink[] }>(`/v1/remote/channels?${query.toString()}`);
      return payload.channels ?? [];
    },
    async sendFrame(channelId: string, frame: RemoteFrame): Promise<{ cursor: number }> {
      return call<{ cursor: number }>(`/v1/remote/channels/${encodeURIComponent(channelId)}/frames`, {
        method: 'POST',
        body: JSON.stringify({ frame }),
      });
    },
    /**
     * 长轮询：带上「我读到第几号」，没有新帧就挂住 `waitMs`。
     * 断开、超时、重连都只是重新带同一个游标问一次，不会漏帧。
     */
    async pollFrames(
      channelId: string,
      input: { since: number; role: RemoteRole; waitMs?: number; signal?: AbortSignal },
    ): Promise<RemotePollResult> {
      const waitMs = Math.min(25_000, Math.max(0, input.waitMs ?? 0));
      const query = new URLSearchParams({
        since: String(Math.max(0, Math.floor(input.since))),
        role: input.role,
        wait: String(waitMs),
      });
      const request = call<RemotePollResult>(
        `/v1/remote/channels/${encodeURIComponent(channelId)}/frames?${query.toString()}`,
        {},
        waitMs + 20_000,
        input.signal,
      );
      return request;
    },
    async closeChannel(channelId: string): Promise<void> {
      await call(`/v1/remote/channels/${encodeURIComponent(channelId)}/close`, { method: 'POST', body: '{}' });
    },
  };
}

export type RemoteClient = ReturnType<typeof createRemoteClient>;

/** 一帧解开后的「带游标」形态，给界面按顺序渲染。 */
export type RemoteIncoming = { cursor: number; seq: number; from: RemoteRole; payload: RemotePayload };

/**
 * 接收端的去重与解密。
 *
 * 游标来自 relay，序号来自发送方：游标决定「我读到哪」，序号决定「这条是不是新的」。
 * 两者都保留，是因为断线之后可能一次拿回好几十帧，跳过旧序号比整段重放便宜。
 */
export function createRemoteInbox(keys: RemoteKeyMaterial, channelId: string) {
  // 去重按 relay 给的游标，不按发送方的序号：序号只保证「同一个进程内递增」，
  // 控制端换一台机器、执行端重启，序号都会从 1 重来。游标是通道自己的单调计数，
  // 换谁说话都不会倒退。
  let lastCursor = 0;
  let dropped = 0;

  return {
    read(frames: RemoteStoredFrame[]): RemoteIncoming[] {
      const out: RemoteIncoming[] = [];
      for (const frame of frames) {
        if (frame.from !== 'device' && frame.from !== 'controller') continue;
        if (!Number.isInteger(frame.cursor) || frame.cursor <= lastCursor) continue;
        const payload = openRemoteFrame(keys, channelId, frame);
        if (!payload) {
          dropped += 1;
          if (Number.isInteger(frame.cursor)) lastCursor = frame.cursor;
          continue;
        }
        lastCursor = frame.cursor;
        out.push({ cursor: frame.cursor, seq: frame.seq, from: frame.from, payload });
      }
      return out;
    },
    /** 换了通道（换了设备）就得从零开始，否则新通道的 1 号帧会被旧游标挡掉。 */
    reset() {
      lastCursor = 0;
      dropped = 0;
    },
    get droppedFrames() {
      return dropped;
    },
  };
}
