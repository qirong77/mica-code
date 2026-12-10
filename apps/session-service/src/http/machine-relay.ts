import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

const MACHINE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_WAIT_MS = 25_000;
const AGENT_STALE_MS = 12_000;
const REQUEST_TTL_MS = 10 * 60_000;

type RelayResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
  error?: string;
  code?: string;
};

type RelayEvent = {
  sequence: number;
  data: string;
};

type RelayRequest = {
  id: string;
  machineId: string;
  method: string;
  target: string;
  headers: Record<string, string>;
  body: string;
  stream: boolean;
  status: 'pending' | 'claimed' | 'completed' | 'cancelled';
  token?: string;
  createdAt: number;
  response?: RelayResponse;
  events: RelayEvent[];
  nextSequence: number;
  done: boolean;
  error?: string;
  responseWaiters: Set<() => void>;
  eventWaiters: Set<() => void>;
};

type Agent = {
  token: string;
  startedAt: number;
  lastSeen: number;
  waiters: Set<() => void>;
};

type SubmitRelayRequest = Pick<RelayRequest, 'method' | 'target' | 'headers' | 'body' | 'stream'>;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function validMachineId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!MACHINE_ID.test(id)) throw new Error('Invalid machine id');
  return id;
}

function waitMs(value: string | null): number {
  const parsed = Number(value ?? 20_000);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(parsed))) : 20_000;
}

export class MachineRelayHub {
  private readonly agents = new Map<string, Agent>();
  private readonly requests = new Map<string, RelayRequest>();
  private readonly pending = new Map<string, Set<string>>();
  private readonly cleanupTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor() {
    this.cleanupTimer = setInterval(() => this.sweep(), 60_000);
    this.cleanupTimer.unref?.();
  }

  touchAgent(
    machineIdValue: string,
    tokenValue: string,
    startedAtValue: unknown = 0,
  ): boolean {
    const machineId = validMachineId(machineIdValue);
    const token = String(tokenValue || '').trim();
    if (!token || token.length > 200) return false;
    const startedAt = Number(startedAtValue);
    if (!Number.isSafeInteger(startedAt) || startedAt < 0) return false;
    const current = this.agents.get(machineId);
    const now = Date.now();
    if (
      current &&
      now - current.lastSeen < AGENT_STALE_MS &&
      current.token !== token &&
      startedAt <= current.startedAt
    ) return false;
    if (current && current.token === token) {
      current.startedAt = Math.max(current.startedAt, startedAt);
      current.lastSeen = now;
    } else {
      for (const wake of [...(current?.waiters ?? [])]) wake();
      this.agents.set(machineId, { token, startedAt, lastSeen: now, waiters: new Set() });
    }
    return true;
  }

  online(machineIdValue: string): boolean {
    const machineId = validMachineId(machineIdValue);
    const agent = this.agents.get(machineId);
    return Boolean(agent && Date.now() - agent.lastSeen < AGENT_STALE_MS);
  }

  submit(machineIdValue: string, input: SubmitRelayRequest): { id: string } {
    if (this.closed) {
      const error = new Error('Session Service is stopping');
      Object.assign(error, { status: 503, code: 'service_stopping' });
      throw error;
    }
    const machineId = validMachineId(machineIdValue);
    if (!this.online(machineId)) {
      const error = new Error('Machine runtime is offline');
      Object.assign(error, { status: 503, code: 'machine_offline' });
      throw error;
    }
    this.sweep();
    const id = randomUUID();
    const request: RelayRequest = {
      id,
      machineId,
      method: input.method,
      target: input.target,
      headers: input.headers,
      body: input.body,
      stream: input.stream,
      status: 'pending',
      createdAt: Date.now(),
      events: [],
      nextSequence: 0,
      done: false,
      responseWaiters: new Set(),
      eventWaiters: new Set(),
    };
    this.requests.set(id, request);
    const pending = this.pending.get(machineId) ?? new Set<string>();
    pending.add(id);
    this.pending.set(machineId, pending);
    this.notifyAgents(machineId);
    return { id };
  }

  async nextCommand(
    machineIdValue: string,
    token: string,
    waitValue: string | null,
    startedAt = 0,
    signal?: AbortSignal,
  ): Promise<RelayRequest | null> {
    const machineId = validMachineId(machineIdValue);
    if (!this.touchAgent(machineId, token, startedAt)) {
      const error = new Error('Machine relay token changed');
      Object.assign(error, { status: 409, code: 'relay_conflict' });
      throw error;
    }
    const deadline = Date.now() + waitMs(waitValue);
    while (!signal?.aborted && !this.closed) {
      const pending = this.pending.get(machineId);
      const requestId = pending?.values().next().value as string | undefined;
      const request = requestId ? this.requests.get(requestId) : undefined;
      if (request) {
        pending!.delete(request.id);
        if (pending!.size === 0) this.pending.delete(machineId);
        request.status = 'claimed';
        request.token = token;
        return request;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await this.waitForAgent(machineId, remaining, signal);
    }
    return null;
  }

  heartbeat(machineId: string, token: string, startedAt = 0): boolean {
    return this.touchAgent(machineId, token, startedAt);
  }

  async waitForResponse(
    machineIdValue: string,
    id: string,
    waitValue: string | null,
    signal?: AbortSignal,
  ): Promise<RelayResponse | null> {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return null;
    const deadline = Date.now() + waitMs(waitValue);
    while (!signal?.aborted && !this.closed) {
      if (request.status === 'completed') {
        const response = request.response ?? {
          status: 502,
          headers: {},
          body: '',
          error: request.error || 'Machine relay failed',
        };
        if (!request.stream) this.requests.delete(id);
        return response;
      }
      if (request.status === 'cancelled') {
        this.removeRequest(request);
        return { status: 499, headers: {}, body: '', error: 'Machine relay request cancelled' };
      }
      if (!this.online(machineId)) {
        this.removeRequest(request);
        return {
          status: 503,
          headers: {},
          body: '',
          error: 'Machine runtime went offline before responding',
          code: 'machine_offline',
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          request.responseWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(remaining, 1000));
        timer.unref?.();
        request.responseWaiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return null;
  }

  respond(machineIdValue: string, token: string, id: string, response: RelayResponse): boolean {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return false;
    if (!this.touchAgent(machineId, token)) return false;
    if (
      request.status !== 'claimed' ||
      request.token !== token
    ) return false;
    request.response = response;
    request.status = 'completed';
    this.notifyResponse(request);
    return true;
  }

  requestActive(machineIdValue: string, token: string, id: string): boolean {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return false;
    if (!this.touchAgent(machineId, token)) return false;
    return Boolean(
      request.status === 'claimed' &&
        request.token === token &&
        this.online(machineIdValue),
    );
  }

  async waitForEvents(
    machineIdValue: string,
    id: string,
    after: number,
    waitValue: string | null,
    signal?: AbortSignal,
  ): Promise<{ events: RelayEvent[]; done: boolean; error?: string } | null> {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return null;
    const deadline = Date.now() + waitMs(waitValue);
    while (!signal?.aborted && !this.closed) {
      const events = request.events.filter((event) => event.sequence > after);
      if (events.length > 0 || request.done || request.error) {
        return {
          events,
          done: request.done,
          ...(request.error ? { error: request.error } : {}),
        };
      }
      if (!this.online(machineId)) {
        this.removeRequest(request);
        return {
          events: [],
          done: true,
          error: 'Machine runtime went offline',
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { events: [], done: false };
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          request.eventWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(remaining, 1000));
        timer.unref?.();
        request.eventWaiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return null;
  }

  pushEvent(machineIdValue: string, token: string, id: string, data: string): boolean {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return false;
    if (!this.touchAgent(machineId, token)) return false;
    if (
      request.status !== 'claimed' ||
      request.token !== token ||
      !request.stream
    ) return false;
    request.events.push({ sequence: ++request.nextSequence, data });
    if (request.events.length > 256) request.events.splice(0, request.events.length - 256);
    this.notifyEvents(request);
    return true;
  }

  finishEvents(machineIdValue: string, token: string, id: string, error?: string): boolean {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return false;
    if (!this.touchAgent(machineId, token)) return false;
    if (
      request.status !== 'claimed' ||
      request.token !== token
    ) return false;
    request.done = true;
    if (error) request.error = error;
    request.status = 'completed';
    this.notifyEvents(request);
    return true;
  }

  cancel(machineIdValue: string, id: string): boolean {
    const machineId = validMachineId(machineIdValue);
    const request = this.requests.get(id);
    if (!request || request.machineId !== machineId) return false;
    request.status = 'cancelled';
    request.done = true;
    request.error = 'Machine relay request cancelled';
    this.notifyResponse(request);
    this.notifyEvents(request);
    this.removeRequest(request);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.cleanupTimer);
    for (const request of this.requests.values()) {
      request.status = 'cancelled';
      request.done = true;
      request.error = 'Session Service stopped';
      this.notifyResponse(request);
      this.notifyEvents(request);
    }
    for (const agent of this.agents.values()) {
      for (const wake of [...agent.waiters]) wake();
    }
    this.agents.clear();
    this.pending.clear();
  }

  private notifyAgents(machineId: string): void {
    const agent = this.agents.get(machineId);
    for (const wake of [...(agent?.waiters ?? [])]) wake();
  }

  private waitForAgent(machineId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const agent = this.agents.get(machineId);
    if (!agent) return wait(Math.min(timeoutMs, 1000), signal);
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        agent.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(timeoutMs, 1000));
      timer.unref?.();
      agent.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  private notifyResponse(request: RelayRequest): void {
    for (const resolve of [...request.responseWaiters]) resolve();
  }

  private notifyEvents(request: RelayRequest): void {
    for (const resolve of [...request.eventWaiters]) resolve();
  }

  private sweep(): void {
    const cutoff = Date.now() - REQUEST_TTL_MS;
    for (const request of this.requests.values()) {
      if (request.createdAt >= cutoff) continue;
      if (request.status === 'completed' || request.status === 'cancelled') {
        this.removeRequest(request);
        continue;
      }
      request.status = 'completed';
      request.done = true;
      request.response = {
        status: 504,
        headers: {},
        body: '',
        error: 'Machine relay request expired',
        code: 'relay_timeout',
      };
      this.notifyResponse(request);
      this.notifyEvents(request);
    }
  }

  private removeRequest(request: RelayRequest): void {
    this.requests.delete(request.id);
    const pending = this.pending.get(request.machineId);
    pending?.delete(request.id);
    if (pending?.size === 0) this.pending.delete(request.machineId);
  }
}

type RelayRouteOptions = {
  hub: MachineRelayHub;
  request: IncomingMessage;
  response: ServerResponse;
  method: string;
  path: string;
  url: URL;
  readJson: (request: IncomingMessage, limit: number) => Promise<Record<string, unknown>>;
  sendJson: (status: number, value: unknown) => Promise<void>;
  maxBodyBytes: number;
};

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key, item]) => key.length > 0 && key.length <= 200 && typeof item === 'string')
      .slice(0, 64)
      .map(([key, item]) => [key.toLowerCase(), String(item).slice(0, 8192)]),
  );
}

function commandView(request: RelayRequest) {
  return {
    id: request.id,
    machineId: request.machineId,
    method: request.method,
    target: request.target,
    headers: request.headers,
    body: request.body,
    stream: request.stream,
  };
}

export async function handleMachineRelayRoute(options: RelayRouteOptions): Promise<boolean> {
  const { request, response, method, path, url, hub, readJson, sendJson, maxBodyBytes } = options;
  const command = /^\/v1\/machines\/([^/]+)\/relay\/commands$/.exec(path);
  if (command && method === 'GET') {
    const abort = new AbortController();
    request.once('aborted', () => abort.abort());
    response.once('close', () => abort.abort());
    try {
      const next = await hub.nextCommand(
        command[1]!,
        url.searchParams.get('token') || '',
        url.searchParams.get('wait'),
        Number(url.searchParams.get('startedAt') || 0),
        abort.signal,
      );
      if (!next) await sendJson(200, { ok: true, data: null });
      else await sendJson(200, { ok: true, data: commandView(next) });
    } catch (error) {
      const status = Number((error as { status?: unknown }).status) || 400;
      await sendJson(status, {
        ok: false,
        error: { code: (error as { code?: string }).code || 'relay_error', message: (error as Error).message },
      });
    }
    return true;
  }

  const heartbeat = /^\/v1\/machines\/([^/]+)\/relay\/heartbeat$/.exec(path);
  if (heartbeat && method === 'POST') {
    const body = await readJson(request, Math.min(maxBodyBytes, 4096));
    const ok = hub.heartbeat(
      heartbeat[1]!,
      String(body.token || ''),
      Number(body.startedAt || 0),
    );
    await sendJson(ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: { code: 'relay_conflict', message: 'relay token changed' } });
    return true;
  }

  const submit = /^\/v1\/machines\/([^/]+)\/relay\/requests$/.exec(path);
  if (submit && method === 'POST') {
    const body = await readJson(request, maxBodyBytes);
    try {
      const result = hub.submit(submit[1]!, {
        method: String(body.method || '').toUpperCase(),
        target: String(body.target || ''),
        headers: stringRecord(body.headers),
        body: typeof body.body === 'string' ? body.body : '',
        stream: body.stream === true,
      });
      await sendJson(202, { ok: true, data: result });
    } catch (error) {
      const status = Number((error as { status?: unknown }).status) || 400;
      await sendJson(status, {
        ok: false,
        error: { code: (error as { code?: string }).code || 'relay_error', message: (error as Error).message },
      });
    }
    return true;
  }

  const result = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)$/.exec(path);
  if (result && method === 'GET') {
    const abort = new AbortController();
    request.once('aborted', () => abort.abort());
    response.once('close', () => abort.abort());
    const value = await hub.waitForResponse(
      result[1]!,
      result[2]!,
      url.searchParams.get('wait'),
      abort.signal,
    );
    if (value) await sendJson(200, { ok: true, data: value });
    else await sendJson(200, { ok: true, data: null });
    return true;
  }

  const active = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)\/active$/.exec(path);
  if (active && method === 'POST') {
    const body = await readJson(request, Math.min(maxBodyBytes, 4096));
    const isActive = hub.requestActive(active[1]!, String(body.token || ''), active[2]!);
    await sendJson(200, { ok: true, data: { active: isActive } });
    return true;
  }

  const completed = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)\/response$/.exec(path);
  if (completed && method === 'POST') {
    const body = await readJson(request, maxBodyBytes);
    const ok = hub.respond(completed[1]!, String(body.token || ''), completed[2]!, {
      status: Number(body.status) || 502,
      headers: stringRecord(body.headers),
      body: typeof body.body === 'string' ? body.body : '',
      ...(typeof body.error === 'string' ? { error: body.error } : {}),
    });
    await sendJson(ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: { code: 'relay_conflict', message: 'request is no longer claimable' } });
    return true;
  }

  const event = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)\/events$/.exec(path);
  if (event && method === 'POST') {
    const body = await readJson(request, maxBodyBytes);
    const ok = hub.pushEvent(
      event[1]!,
      String(body.token || ''),
      event[2]!,
      typeof body.data === 'string' ? body.data : '',
    );
    await sendJson(ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: { code: 'relay_conflict', message: 'stream is no longer claimable' } });
    return true;
  }
  if (event && method === 'GET') {
    const abort = new AbortController();
    request.once('aborted', () => abort.abort());
    response.once('close', () => abort.abort());
    const value = await hub.waitForEvents(
      event[1]!,
      event[2]!,
      Number(url.searchParams.get('after') || 0),
      url.searchParams.get('wait'),
      abort.signal,
    );
    await sendJson(value ? 200 : 404, value ? { ok: true, data: value } : { ok: false, error: { code: 'not_found', message: 'relay stream not found' } });
    return true;
  }

  const finished = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)\/finish$/.exec(path);
  if (finished && method === 'POST') {
    const body = await readJson(request, Math.min(maxBodyBytes, 16 * 1024));
    const ok = hub.finishEvents(
      finished[1]!,
      String(body.token || ''),
      finished[2]!,
      typeof body.error === 'string' ? body.error : undefined,
    );
    await sendJson(ok ? 200 : 409, ok ? { ok: true } : { ok: false, error: { code: 'relay_conflict', message: 'stream is no longer claimable' } });
    return true;
  }

  const cancelled = /^\/v1\/machines\/([^/]+)\/relay\/requests\/([^/]+)\/cancel$/.exec(path);
  if (cancelled && method === 'POST') {
    hub.cancel(cancelled[1]!, cancelled[2]!);
    await sendJson(200, { ok: true });
    return true;
  }
  return false;
}
