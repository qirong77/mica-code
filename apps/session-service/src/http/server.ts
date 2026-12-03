import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createApplicationService, translateStorageError, type ApplicationService } from '../application/service.js';
import { JSON_LIMIT, ServiceError, invalid, type MachineRepository, type ObjectStore, type SessionRepository, type SettingsRepository } from '../application/ports.js';
import { registerMachine } from '../application/machines.js';
import { putSetting, settingKey } from '../application/settings.js';
import { lifecycleRoute } from './lifecycle-routes.js';
import { pluginDataRoute, putPluginData, type PluginDataRepository } from './plugin-data.js';

export interface HttpServerOptions {
  token?: string;
  maxBodyBytes?: number;
  objectMaxBodyBytes?: number;
  pluginData?: PluginDataRepository;
  settings?: SettingsRepository;
  machines?: MachineRepository;
}

const OBJECT_LIMIT = 64 * 1024 * 1024;

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('content-length', Buffer.byteLength(body));
  response.end(body);
}

function sendError(response: ServerResponse, error: unknown): void {
  const serviceError = translateStorageError(error);
  sendJson(response, serviceError.status, {
    ok: false,
    error: {
      code: serviceError.code,
      message: serviceError.status === 500 ? 'Internal server error' : serviceError.message,
      ...(serviceError.details === undefined ? {} : { details: serviceError.details }),
    },
  });
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(request.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ServiceError(422, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) {
      request.resume();
      throw new ServiceError(422, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const body = await readBody(request, maxBytes);
  if (body.byteLength === 0) return {};
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw invalid('Request body must be a valid JSON object');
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

  return createServer(async (request, response) => {
    try {
      const method = request.method ?? 'GET';
      const path = pathname(request);
      if (method === 'GET' && path === '/health') {
        sendJson(response, 200, { ok: true, status: 'ok' });
        return;
      }
      if (token && bearer(request) !== token) {
        sendJson(response, 401, { ok: false, error: { code: 'unauthorized', message: 'Unauthorized' } });
        return;
      }
      if (method === 'POST' && path === '/v1/machines/register' && options.machines) {
        const body = await readJson(request, Math.min(maxBodyBytes, 4096));
        sendJson(response, 200, { ok: true, data: registerMachine(options.machines, body) });
        return;
      }
      // 设置页把「本机名称」画成下拉列表：列的是这个账号已经登记过的机器。
      if (method === 'GET' && path === '/v1/machines' && options.machines) {
        sendJson(response, 200, { ok: true, data: { machines: options.machines.list() } });
        return;
      }
      const pluginRoute = pluginDataRoute(path);
      if (pluginRoute && options.pluginData) {
        if (method === 'GET') {
          sendJson(response, 200, {
            ok: true,
            data: options.pluginData.get(pluginRoute.sessionId, pluginRoute.pluginId, pluginRoute.kind),
          });
          return;
        }
        if (method === 'PUT') {
          const body = await readJson(request, maxBodyBytes);
          sendJson(response, 200, { ok: true, data: putPluginData(options.pluginData, body, pluginRoute) });
          return;
        }
      }
      const settingRoute = /^\/v1\/settings\/([^/]+)$/.exec(path);
      if (settingRoute && options.settings && (method === 'GET' || method === 'PUT')) {
        const key = settingKey(settingRoute[1]!);
        const data = method === 'GET'
          ? options.settings.getSetting(key)
          : putSetting(options.settings, key, await readJson(request, maxBodyBytes));
        sendJson(response, 200, { ok: true, data });
        return;
      }
      if (method === 'GET' && path === '/v1/sessions') {
        sendJson(response, 200, { ok: true, data: await service.listSessions(pageQuery(request)) });
        return;
      }
      if (method === 'GET' && path === '/v1/stats') {
        sendJson(response, 200, { ok: true, data: await service.statsOverview() });
        return;
      }
      if (method === 'POST' && path === '/v1/sessions') {
        const body = headerContext(request, await readJson(request, maxBodyBytes));
        sendJson(response, 201, { ok: true, data: await service.createSession(body) });
        return;
      }
      // 搜索必须排在 `/v1/sessions/:id` 之前，否则 "search" 会被当成会话 id。
      if (method === 'GET' && path === '/v1/sessions/search') {
        const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const rawLimit = params.get('limit');
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
          throw invalid('limit must be an integer between 1 and 200');
        sendJson(response, 200, { ok: true, data: await service.searchSessions({ q: params.get('q') ?? '', limit }) });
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
          sendJson(response, lifecycle.status, { ok: true, data: lifecycle.data });
          return;
        }
      }
      if (sessionRouteValue !== undefined) {
        const { id: sessionId, action } = sessionRouteValue;
        if (method === 'GET' && action === 'meta') {
          sendJson(response, 200, { ok: true, data: await service.sessionMeta(sessionId) });
          return;
        }
        if (method === 'GET' && action === 'history') {
          sendJson(response, 200, { ok: true, data: await service.sessionHistory(sessionId) });
          return;
        }
        if (method === 'GET' && action === undefined) {
          sendJson(response, 200, { ok: true, data: await service.getSession(sessionId) });
          return;
        }
        const body = headerContext(request, await readJson(request, maxBodyBytes));
        if (method === 'POST' && action === 'checkpoint') {
          sendJson(response, 200, { ok: true, data: await service.checkpoint(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'lease') {
          sendJson(response, 200, { ok: true, data: await service.lease(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'turns') {
          sendJson(response, 200, { ok: true, data: await service.appendTurn(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'append') {
          sendJson(response, 200, { ok: true, data: await service.append(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'usage') {
          sendJson(response, 200, { ok: true, data: await service.usage(sessionId, body) });
          return;
        }
        if (method === 'POST' && action === 'compact') {
          sendJson(response, 200, { ok: true, data: await service.compact(sessionId, body) });
          return;
        }
      }
      if (method === 'GET' && path === '/v1/changes') {
        sendJson(response, 200, { ok: true, data: await service.changes(pageQuery(request)) });
        return;
      }
      if (method === 'POST' && path === '/v1/objects') {
        const body = await readBody(request, objectMaxBodyBytes);
        const result = await service.putObject(body, {});
        sendJson(response, 201, { ok: true, data: result });
        return;
      }
      const objectHash = objectHashFrom(path);
      if (method === 'GET' && objectHash !== undefined) {
        const result = await service.getObject(objectHash);
        response.statusCode = 200;
        response.setHeader('content-type', result.mimeType ?? 'application/octet-stream');
        response.setHeader('cache-control', 'no-store');
        response.setHeader('content-disposition', 'attachment');
        response.setHeader('content-length', result.data.byteLength);
        response.end(Buffer.from(result.data));
        return;
      }
      sendJson(response, 404, { ok: false, error: { code: 'not_found', message: 'Route not found' } });
    } catch (error) {
      sendError(response, error);
    }
  });
}

export function startSessionServer(
  dependencies: { repository: SessionRepository; objects: ObjectStore } | ApplicationService,
  options: HttpServerOptions & { host: string; port: number },
): Server {
  const server = createSessionServer(dependencies, options);
  server.listen(options.port, options.host);
  return server;
}
