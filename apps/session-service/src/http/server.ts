import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { newTiming, timingFields, timings } from '../request-timing.js';
import {
  decodeMicaWire,
  encodeMicaWire,
  gunzipMicaWire,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_HEADER,
  MICA_WIRE_JSON_TYPE,
  MICA_WIRE_VERSION,
} from './wireObfuscation.js';
import { createApplicationService, translateStorageError, type ApplicationService } from '../application/service.js';
import { JSON_LIMIT, ServiceError, invalid, type MachineRepository, type ObjectStore, type SessionRepository, type SettingsRepository, type ThreadsRepository } from '../application/ports.js';
import { registerMachine } from '../application/machines.js';
import { putSetting, settingKey } from '../application/settings.js';
import { expectedRevisionOf, getThread, MAX_THREAD_DOCUMENT_BYTES, putThread, threadId } from '../application/threads.js';
import { lifecycleRoute } from './lifecycle-routes.js';
import { pluginDataRoute, putPluginData, type PluginDataRepository } from './plugin-data.js';
import { handleMachineRelayRoute, type MachineRelayHub } from './machine-relay.js';
import {
  MICA_CLIENT_VERSION_HEADER,
  MICA_MACHINE_ID_HEADER,
  MICA_SERVER_VERSION_HEADER,
  sessionServiceVersion,
} from '../version.js';

export interface HttpServerOptions {
  token?: string;
  maxBodyBytes?: number;
  objectMaxBodyBytes?: number;
  pluginData?: PluginDataRepository;
  settings?: SettingsRepository;
  machines?: MachineRepository;
  threads?: ThreadsRepository;
  relay?: MachineRelayHub;
}

const OBJECT_LIMIT = 64 * 1024 * 1024;
/** 超过这个耗时就留一条日志：单线程服务里，慢请求就是别的请求的排队时间。 */
const SLOW_REQUEST_MS = 300;

type SendJson = (status: number, value: unknown) => Promise<void>;

function payloadTooLarge(maxBytes: number): ServiceError {
  return new ServiceError(422, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
}

async function sendError(sendJson: SendJson, error: unknown, trace?: string): Promise<void> {
  const serviceError = translateStorageError(error);
  await sendJson(serviceError.status, {
    ok: false,
    error: {
      code: serviceError.code,
      message: serviceError.status === 500 ? 'Internal server error' : serviceError.message,
      ...(serviceError.details === undefined ? {} : { details: serviceError.details }),
      ...(trace === undefined ? {} : { trace }),
    },
  });
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const timing = timings.getStore();
  const startedAt = performance.now();
  const contentLength = Number(request.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    request.resume();
    throw payloadTooLarge(maxBytes);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) {
      request.resume();
      throw payloadTooLarge(maxBytes);
    }
    chunks.push(buffer);
  }
  const receivedAt = performance.now();
  if (timing) {
    timing.inputBytes = size;
    timing.receiveMs = receivedAt - startedAt;
  }
  const wire = request.headers[MICA_WIRE_HEADER] === MICA_WIRE_VERSION;
  let body = Buffer.concat(chunks, size);
  if (wire) {
    // wire body：XOR(gzip(明文))，是否压缩由 x-mica-wire-encoding 标记；不走 HTTP Content-Encoding。
    const compressed = request.headers[MICA_WIRE_ENCODING_HEADER] === MICA_WIRE_ENCODING_BR;
    try {
      body = await decodeMicaWire(body, compressed, maxBytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw payloadTooLarge(maxBytes);
      throw invalid('Invalid compressed request body');
    }
    if (timing) timing.decodeMs = performance.now() - receivedAt;
    return body;
  }
  const encoding = request.headers['content-encoding']?.trim().toLowerCase();
  if (encoding === 'gzip') {
    try {
      body = await gunzipMicaWire(body, { maxOutputLength: maxBytes });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw payloadTooLarge(maxBytes);
      throw invalid('Invalid gzip request body');
    }
  } else if (encoding !== undefined && encoding !== 'identity') {
    throw new ServiceError(422, 'unsupported_content_encoding', 'Unsupported request Content-Encoding');
  }
  if (timing) timing.decodeMs = performance.now() - receivedAt;
  return body;
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const body = await readBody(request, maxBytes);
  if (body.byteLength === 0) return {};
  const parseAt = performance.now();
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw invalid('Request body must be a valid JSON object');
  } finally {
    const timing = timings.getStore();
    if (timing) timing.decodeMs = (timing.decodeMs ?? 0) + performance.now() - parseAt;
  }
}

function query(request: IncomingMessage): URLSearchParams {
  return new URL(request.url ?? '/', 'http://session-service.invalid').searchParams;
}

function pageQuery(request: IncomingMessage): { cursor?: string; limit?: number } {
  const params = query(request);
  const cursor = params.get('cursor');
  if (cursor !== null && (!/^[0-9]+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
    throw invalid('cursor must be a non-negative integer');
  const rawLimit = params.get('limit');
  if (rawLimit === null) return params.get('cursor') ? { cursor: params.get('cursor')! } : {};
  const limit = Number(rawLimit);
  // 上限从 500 提到 5000：列表行现在只带轻字段（~260B/条），2500 个会话一页就能取完，
  // 少翻页 = 少几次跨公网往返。数据库按 offset/limit 取，代价可忽略。
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000)
    throw invalid('limit must be an integer between 1 and 5000');
  return { ...(params.get('cursor') ? { cursor: params.get('cursor')! } : {}), limit };
}

function statsQuery(request: IncomingMessage): { from?: string; to?: string } {
  const params = query(request);
  const day = (name: 'from' | 'to') => {
    const value = params.get(name);
    if (value === null) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${name} must be YYYY-MM-DD`);
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value)
      throw invalid(`${name} is not a valid calendar day`);
    return value;
  };
  const from = day('from');
  const to = day('to');
  if (from && to && from > to) throw invalid('from must not be after to');
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function headerContext(request: IncomingMessage, body: Record<string, unknown>): Record<string, unknown> {
  const operationId = request.headers['x-operation-id'];
  const revision = request.headers['x-expected-revision'];
  return {
    ...body,
    ...(body.operationId === undefined && typeof operationId === 'string' ? { operationId } : {}),
    ...(body.expectedRevision === undefined && typeof revision === 'string'
      ? { expectedRevision: Number(revision) }
      : {}),
  };
}

/**
 * The creating machine is immutable session provenance, not an authorization
 * token. Older cloud drafts lost it, so use the caller identity only when the
 * submitted metadata has no owner and never replace an existing one.
 */
function withOriginMachine(
  request: IncomingMessage,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const raw = request.headers[MICA_MACHINE_ID_HEADER];
  const machineId = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(machineId)) return body;
  const metadata = body.metadata;
  if (metadata !== undefined && (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)))
    return body;
  const value = (metadata ?? {}) as Record<string, unknown>;
  if (typeof value.originMachineId === 'string' && value.originMachineId.trim()) return body;
  return {
    ...body,
    metadata: { ...value, originMachineId: machineId },
  };
}

function bearer(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith('Bearer ')) return authorization.slice(7);
  const header = request.headers['x-session-service-token'];
  return typeof header === 'string' ? header : undefined;
}

function pathname(request: IncomingMessage): string {
  const value = new URL(request.url ?? '/', 'http://session-service.invalid').pathname;
  return value === '/' ? value : value.replace(/\/$/, '');
}

function isExpectedLongPoll(path: string): boolean {
  return /^\/v1\/machines\/[^/]+\/relay\/(?:commands|requests\/[^/]+(?:\/events)?)$/.test(path);
}

function sessionRoute(path: string, prefix: string): { id: string; action?: string } | undefined {
  if (!path.startsWith(`${prefix}/`)) return undefined;
  const rest = path.slice(prefix.length + 1).split('/');
  if (!rest[0] || rest.length > 2 || (rest.length === 2 && !rest[1])) return undefined;
  try {
    return { id: decodeURIComponent(rest[0]), ...(rest[1] ? { action: rest[1] } : {}) };
  } catch {
    return undefined;
  }
}

function etagMatches(value: string | string[] | undefined, etag: string): boolean {
  if (value === undefined) return false
  const header = Array.isArray(value) ? value.join(',') : value
  return header.split(',').some((candidate) => {
    const token = candidate.trim()
    return token === '*' || token === etag || token === `W/${etag}`
  })
}

function objectHashFrom(path: string): string | undefined {
  const prefix = '/v1/objects/';
  if (!path.startsWith(prefix)) return undefined;
  const rest = path.slice(prefix.length);
  if (!rest || rest.includes('/')) return undefined;
  try {
    return decodeURIComponent(rest);
  } catch {
    return undefined;
  }
}

export function createSessionServer(
  dependencies: { repository: SessionRepository; objects: ObjectStore } | ApplicationService,
  options: HttpServerOptions = {},
): Server {
  const service: ApplicationService =
    'createSession' in dependencies
      ? dependencies
      : createApplicationService(dependencies.repository, dependencies.objects);
  const token = options.token ?? process.env.MICA_SESSION_SERVICE_TOKEN ?? '';
  const maxBodyBytes = options.maxBodyBytes ?? JSON_LIMIT;
  const objectMaxBodyBytes = options.objectMaxBodyBytes ?? OBJECT_LIMIT;

  return createServer((request, response) => {
    const timing = newTiming(request.headers['x-mica-trace']);
    response.setHeader('x-mica-trace', timing.trace);
    return timings.run(timing, () => handle(request, response));
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const timing = timings.getStore()!;
    // 慢请求与出错请求各留一行：没有这行日志，线上只能靠 nginx 侧反推「谁慢、慢多少」。
    const startedAt = performance.now();
    const requestMethod = request.method ?? 'GET';
    const requestPath = pathname(request);
    response.on('close', () => {
      const elapsed = performance.now() - startedAt;
      // Relay command/response endpoints deliberately wait up to 25s. Logging
      // every normal poll as a slow request floods journal and hides the real
      // latency signals; errors and unusually long polls still remain visible.
      if (requestMethod === 'GET' && isExpectedLongPoll(requestPath) && response.statusCode < 400 && elapsed < 30_000) return;
      if (elapsed < SLOW_REQUEST_MS && response.statusCode < 400) return;
      const ua = request.headers['user-agent'] ?? '-';
      const clientVersion = request.headers[MICA_CLIENT_VERSION_HEADER] ?? '-';
      console.error(
        `[request] ${request.method} ${pathname(request)} ${response.statusCode} ${elapsed.toFixed(0)}ms ` +
          `client=${clientVersion} server=${sessionServiceVersion()} ${timingFields(timing, performance.now())} ua=${ua}`,
      );
    });
    const wire = request.headers[MICA_WIRE_HEADER] === MICA_WIRE_VERSION;
    const serverVersion = sessionServiceVersion();
    response.setHeader(MICA_SERVER_VERSION_HEADER, serverVersion);
    const jsonType = wire ? MICA_WIRE_JSON_TYPE : 'application/json; charset=utf-8';
    const send = async (status: number, data: Uint8Array, contentType: string, encodeAt = performance.now()) => {
      const encoded = wire ? await encodeMicaWire(data) : { body: data, compressed: false };
      response.statusCode = status;
      if (!response.hasHeader('cache-control')) response.setHeader('cache-control', 'no-store');
      if (!response.hasHeader('vary')) response.setHeader('vary', 'X-Mica-Wire, Accept-Encoding');
      response.setHeader('content-type', contentType);
      if (wire) {
        response.setHeader(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
        if (encoded.compressed) response.setHeader(MICA_WIRE_ENCODING_HEADER, MICA_WIRE_ENCODING_BR);
      }
      response.setHeader('content-length', encoded.body.byteLength);
      timing.outputBytes = encoded.body.byteLength;
      timing.replyAt = performance.now();
      timing.encodeMs = timing.replyAt - encodeAt;
      response.end(encoded.body);
    };
    const sendJson: SendJson = (status, value) => {
      const encodeAt = performance.now();
      return send(status, Buffer.from(JSON.stringify(value)), jsonType, encodeAt);
    };
    try {
      if (request.headers[MICA_WIRE_HEADER] !== undefined && !wire) {
        request.resume();
        throw new ServiceError(422, 'unsupported_wire_version', 'Unsupported X-Mica-Wire version');
      }
      const method = requestMethod;
      const path = requestPath;
      if (method === 'GET' && path === '/health') {
        await sendJson(200, { ok: true, status: 'ok', version: serverVersion });
        return;
      }
      if (token && bearer(request) !== token) {
        await sendJson(401, { ok: false, error: { code: 'unauthorized', message: 'Unauthorized', trace: timing.trace } });
        return;
      }
      if (
        options.relay &&
        (await handleMachineRelayRoute({
          hub: options.relay,
          request,
          response,
          method,
          path,
          url: new URL(request.url ?? '/', 'http://session-service.invalid'),
          readJson,
          sendJson,
          maxBodyBytes,
        }))
      ) {
        return;
      }
      if (method === 'POST' && path === '/v1/machines/register' && options.machines) {
        const body = await readJson(request, Math.min(maxBodyBytes, 4096));
        await sendJson(200, { ok: true, data: await registerMachine(options.machines, body) });
        return;
      }
      // 设置页把「本机名称」画成下拉列表：列的是这个账号已经登记过的机器。
      if (method === 'GET' && path === '/v1/machines' && options.machines) {
        const machines = await options.machines.list();
        await sendJson(200, {
          ok: true,
          data: {
            machines: machines.map((machine) => ({
              ...machine,
              ...(options.relay ? { online: options.relay.online(machine.machineId) } : {}),
            })),
          },
        });
        return;
      }
      const pluginRoute = pluginDataRoute(path);
      if (pluginRoute && options.pluginData) {
        if (method === 'GET') {
          await sendJson(200, {
            ok: true,
            data: await options.pluginData.get(pluginRoute.sessionId, pluginRoute.pluginId, pluginRoute.kind),
          });
          return;
        }
        if (method === 'PUT') {
          const body = await readJson(request, maxBodyBytes);
          await sendJson(200, { ok: true, data: await putPluginData(options.pluginData, body, pluginRoute) });
          return;
        }
      }
      if (path === '/v1/threads' && options.threads && method === 'GET') {
        const threads = await options.threads.listThreads();
        const encodeAt = performance.now();
        // 删除再创建可能复用 revision 和时间戳。复验与 200 用同一份完整快照，命中时不做 wire 压缩。
        const body = Buffer.from(JSON.stringify({ ok: true, data: { threads } }));
        const digest = createHash('sha256').update(body).digest('hex');
        const etag = `"threads-${wire ? MICA_WIRE_VERSION : 'json'}-${digest}"`;
        response.setHeader('etag', etag);
        response.setHeader('cache-control', 'private, no-cache');
        response.setHeader('vary', 'X-Mica-Wire, Accept-Encoding, Authorization');
        if (etagMatches(request.headers['if-none-match'], etag)) {
          response.statusCode = 304;
          timing.outputBytes = 0;
          timing.replyAt = performance.now();
          timing.encodeMs = timing.replyAt - encodeAt;
          response.end();
          return;
        }
        await send(200, body, jsonType, encodeAt);
        return;
      }
      const threadRoute = /^\/v1\/threads\/([^/]+)$/.exec(path);
      if (threadRoute && options.threads) {
        const id = threadId(threadRoute[1]!);
        if (method === 'GET') {
          await sendJson(200, { ok: true, data: { thread: await getThread(options.threads, id) } });
          return;
        }
        if (method === 'PUT') {
          const body = await readJson(request, Math.min(maxBodyBytes, MAX_THREAD_DOCUMENT_BYTES + 4096));
          await sendJson(200, { ok: true, data: await putThread(options.threads, id, body) });
          return;
        }
        if (method === 'DELETE') {
          const query_ = query(request);
          const raw = query_.get('expectedRevision');
          const expected = raw === null ? undefined : expectedRevisionOf(Number(raw));
          if (raw !== null && raw !== '' && !/^\d+$/.test(raw)) throw invalid('expectedRevision must be a non-negative integer');
          await sendJson(200, { ok: true, data: await options.threads.deleteThread(id, expected) });
          return;
        }
      }
      const settingRoute = /^\/v1\/settings\/([^/]+)$/.exec(path);
      if (settingRoute && options.settings && (method === 'GET' || method === 'PUT')) {
        const key = settingKey(settingRoute[1]!);
        const data = method === 'GET'
          ? await options.settings.getSetting(key)
          : await putSetting(options.settings, key, await readJson(request, maxBodyBytes));
        await sendJson(200, { ok: true, data });
        return;
      }
      if (method === 'GET' && path === '/v1/sessions') {
        const page = pageQuery(request);
        const params = query(request);
        const sync = params.get('sync') === '1' && !page.cursor && page.limit === 5000;
        const since = params.get('since');
        const version = since && /^\d{1,16}\.[a-z0-9-]{1,64}\.[a-f0-9]{24}$/.test(since) ? since : undefined;
        await sendJson(200, { ok: true, data: await service.listSessions(sync ? { ...page, sync, since: version } : page) });
        return;
      }
      if (method === 'GET' && path === '/v1/sessions/running') {
        await sendJson(200, { ok: true, data: await service.liveSessions() });
        return;
      }
      if (method === 'GET' && path === '/v1/stats') {
        await sendJson(200, { ok: true, data: await service.statsOverview(statsQuery(request)) });
        return;
      }
      if (method === 'POST' && path === '/v1/sessions') {
        const body = withOriginMachine(
          request,
          headerContext(request, await readJson(request, maxBodyBytes)),
        );
        await sendJson(201, { ok: true, data: await service.createSession(body) });
        return;
      }
      // 搜索必须排在 `/v1/sessions/:id` 之前，否则 "search" 会被当成会话 id。
      if (method === 'GET' && path === '/v1/sessions/search') {
        const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const rawLimit = params.get('limit');
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
          throw invalid('limit must be an integer between 1 and 200');
        await sendJson(200, { ok: true, data: await service.searchSessions({ q: params.get('q') ?? '', limit }) });
        return;
      }
      const sessionPrefix = '/v1/sessions';
      const sessionRouteValue = sessionRoute(path, sessionPrefix);
      if ('repository' in dependencies) {
        const lifecycle = await lifecycleRoute(
          dependencies.repository, method, path, sessionRouteValue,
          async () => headerContext(request, await readJson(request, maxBodyBytes)),
          () => pageQuery(request), () => query(request),
        );
        if (lifecycle) {
          await sendJson(lifecycle.status, { ok: true, data: lifecycle.data });
          return;
        }
      }
      if (sessionRouteValue !== undefined) {
        const { id: sessionId, action } = sessionRouteValue;
        if (method === 'GET' && action === 'meta') {
          await sendJson(200, {
            ok: true,
            data: await service.sessionMeta(
              sessionId,
              query(request).get('timings') === '1',
              query(request).get('prompt') === '1',
            ),
          });
          return;
        }
        if (method === 'GET' && action === 'diagnostics') {
          await sendJson(200, { ok: true, data: await service.sessionDiagnostics(sessionId) });
          return;
        }
        if (method === 'GET' && action === 'checkpoint-receipt') {
          const key = query(request).get('idempotencyKey');
          if (!key) throw invalid('idempotencyKey is required');
          await sendJson(200, { ok: true, data: await service.checkpointReceipt(sessionId, key) });
          return;
        }
        if (method === 'GET' && action === 'history') {
          const meta = await service.sessionMeta(sessionId);
          const revision = Number.isSafeInteger(meta.revision) && Number(meta.revision) >= 0
            ? Number(meta.revision)
            : 0;
          const updatedAt = meta.updatedAt ?? meta.createdAt ?? 0;
          const includeMeta = query(request).get('meta') === '1';
          const suffix = includeMeta ? `-meta-${meta.usageCount ?? 0}` : '';
          const etag = `"history-${sessionId}-${revision}-${updatedAt}${suffix}"`;
          response.setHeader('etag', etag);
          response.setHeader('cache-control', 'private, no-cache');
          if (etagMatches(request.headers['if-none-match'], etag)) {
            // Do not return 304 from the metadata read alone. A checkpoint can
            // commit between that read and this branch, making the client keep
            // an old history forever. The history read is a single SQLite read
            // transaction, so it is the final conditional-validation point.
            const current = await service.sessionHistory(sessionId, revision);
            if (current.revision === revision) {
              response.statusCode = 304;
              response.removeHeader('content-type');
              response.removeHeader('content-length');
              response.end();
              return;
            }
            response.removeHeader('etag');
            await sendJson(200, { ok: true, data: current });
            return;
          }
          const history = await service.sessionHistory(sessionId, revision);
          // A concurrent write can land between the meta and history reads.
          // Never cache or attach metadata to a different revision.
          const consistent = history.revision === revision;
          if (!consistent) response.removeHeader('etag');
          await sendJson(200, { ok: true, data: includeMeta && consistent ? { ...history, serviceMeta: meta } : history });
          return;
        }
        if (method === 'GET' && action === 'usage') {
          await sendJson(200, { ok: true, data: await service.sessionUsage(sessionId) });
          return;
        }
        if (method === 'GET' && action === undefined) {
          await sendJson(200, { ok: true, data: await service.getSession(sessionId) });
          return;
        }
        const body = headerContext(request, await readJson(request, maxBodyBytes));
        if (method === 'POST' && action === 'checkpoint') {
          const ack = query(request).get('ack') === 'revision' ? 'revision' : undefined;
          // metadata 缺席 = 「保留服务端原 metadata」（客户端按摘要省略没变的块）。
          // 这时不能因为带了机器头就凭空造一个 {originMachineId} 把原 metadata 顶掉。
          const checkpointBody = body.metadata === undefined ? body : withOriginMachine(request, body);
          await sendJson(200, {
            ok: true,
            data: await service.checkpoint(sessionId, checkpointBody, ack),
          });
          return;
        }
        if (method === 'POST' && action === 'lease') {
          await sendJson(200, { ok: true, data: await service.lease(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'turns') {
          await sendJson(200, { ok: true, data: await service.appendTurn(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'append') {
          await sendJson(200, { ok: true, data: await service.append(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'usage') {
          await sendJson(200, { ok: true, data: await service.usage(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'compact') {
          await sendJson(200, { ok: true, data: await service.compact(sessionId, body) });
          return;
        }
      }
      if (method === 'GET' && path === '/v1/changes') {
        await sendJson(200, { ok: true, data: await service.changes(pageQuery(request)) });
        return;
      }
      if (method === 'POST' && path === '/v1/objects') {
        const body = await readBody(request, objectMaxBodyBytes);
        const result = await service.putObject(body, {});
        await sendJson(201, { ok: true, data: result });
        return;
      }
      const objectHash = objectHashFrom(path);
      if (method === 'GET' && objectHash !== undefined) {
        const result = await service.getObject(objectHash);
        response.setHeader('content-disposition', 'attachment');
        await send(200, result.data, result.mimeType ?? 'application/octet-stream');
        return;
      }
      await sendJson(404, { ok: false, error: { code: 'not_found', message: 'Route not found', trace: timing.trace } });
    } catch (error) {
      const translated = translateStorageError(error);
      if (translated.status >= 400) {
        const route = sessionRoute(requestPath, '/v1/sessions');
        const details = translated.details && typeof translated.details === 'object'
          ? translated.details as {
              sessionId?: unknown;
              lease?: { kind?: unknown; expiresAt?: unknown };
            }
          : null;
        const sessionId = typeof details?.sessionId === 'string'
          ? details.sessionId
          : route?.id;
        // lease_conflict 只打 code 时查不出「被谁挡了、还要挡多久」：把持有者类型与
        // 过期时刻一并落日志（不含 ownerId 本身），下一次复现不用再靠猜。
        const lease = details?.lease;
        const leaseFields =
          typeof lease?.kind === 'string' && typeof lease.expiresAt === 'number'
            ? ` leaseKind=${lease.kind} leaseExpiresAt=${lease.expiresAt}`
            : '';
        const operationId = request.headers['x-operation-id'];
        const expectedRevision = request.headers['x-expected-revision'];
        console.error(
          `[request-error] ${requestMethod} ${requestPath} ${translated.status} ` +
          `code=${translated.code} session=${sessionId ?? '-'} trace=${timing.trace} ` +
          `expectedRevision=${expectedRevision ?? '-'} operationId=${operationId ?? '-'}${leaseFields}`,
        );
      }
      try {
        await sendError(sendJson, error, timing.trace);
      } catch {
        response.destroy();
      }
    }
  }
}
