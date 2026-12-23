import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants as zlibConstants, gunzip } from 'node:zlib';
import { createGunzip } from 'node:zlib';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { micaFetch } from './networkProxy.js';

export const MICA_WIRE_HEADER = 'x-mica-wire';
/** 只有 v2：先 brotli 压明文，再做 XOR 遮掩（见 encodeMicaWire）。旧 v1 已删除，不做兼容。 */
export const MICA_WIRE_VERSION = '2';
export const MICA_WIRE_ENCODING_HEADER = 'x-mica-wire-encoding';
export const MICA_WIRE_ENCODING_BR = 'br';
export const MICA_WIRE_JSON_TYPE = 'application/x-mica-json';
const KEY = Buffer.from('MICA', 'ascii');
const brotliCompressAsync = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);
export const gunzipMicaWire = promisify(gunzip);
const DEFAULT_BODY_INACTIVITY_TIMEOUT_MS = 30_000;

/** The connection delivered response headers but stopped making progress. */
export class SessionServiceBodyTimeoutError extends Error {
  constructor(
    readonly kind: 'inactivity' | 'deadline',
    message: string,
  ) {
    super(message);
    this.name = 'SessionServiceBodyTimeoutError';
  }
}

export type SessionServiceReadOptions = {
  /** Reset after every received chunk. A slow stream with steady progress is not cut off. */
  inactivityTimeoutMs?: number;
  /** Optional hard budget for the whole response body, used by lease deadlines. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (receivedBytes: number) => void;
};

/** Fixed payload obfuscation, not encryption. The input is never modified. */
export function obfuscateMicaWire(input: Uint8Array): Buffer<ArrayBuffer> {
  const bytes = Buffer.from(input);
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= KEY[i % KEY.length]!;
  return bytes;
}

/**
 * 先 brotli 压明文，再做 XOR 遮掩；结果整体作为 HTTP body（用 `x-mica-wire-encoding: br`
 * 标记是否压缩），不走 HTTP Content-Encoding。顺序很关键：如果先 XOR 再压缩，4 字节
 * 循环的 XOR 会把重复文本错位——同一份会话详情（2.07MB）gzip 直压 485KB、brotli 直压 367KB，
 * 先 XOR 再 gzip 会涨到 807KB。先压后遮一样「不能直接被读懂」，但拿回完整压缩率。
 */
export async function encodeMicaWire(input: Uint8Array): Promise<{ body: Buffer<ArrayBuffer>; compressed: boolean }> {
  if (input.length >= 1024) {
    const compressed = await brotliCompressAsync(input, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      },
    });
    if (compressed.length < input.length) return { body: obfuscateMicaWire(compressed), compressed: true };
  }
  return { body: obfuscateMicaWire(input), compressed: false };
}

/** 还原 wire body：先 XOR，再（按需）brotli 解压。 */
export async function decodeMicaWire(
  input: Uint8Array,
  compressed: boolean,
  maxOutputLength?: number,
): Promise<Buffer<ArrayBuffer>> {
  const plain = obfuscateMicaWire(input);
  if (!compressed) return plain;
  return await brotliDecompressAsync(plain, maxOutputLength === undefined ? undefined : { maxOutputLength });
}

/** 按请求头还原一份 wire 请求体（测试替身 / 非 fetch 传输用；非 wire 请求原样返回）。 */
export async function decodeMicaWireRequestBody(input: Uint8Array, headers: Headers): Promise<Buffer> {
  if (headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) return Buffer.from(input);
  return await decodeMicaWire(input, headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR);
}

export type SessionServiceFetch = (url: URL, init: RequestInit) => Promise<Response>;

export function isCertificateVerificationError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (value == null || seen.has(value)) return false;
    seen.add(value);
    if (typeof value === 'string') {
      return /unknown certificate verification error|certificate verify failed|unable to verify|certificate is not trusted|self[- ]signed certificate|ERR_TLS_CERT_ALTNAME_INVALID/i.test(value);
    }
    if (typeof value !== 'object') return false;
    const candidate = value as { message?: unknown; code?: unknown; cause?: unknown };
    return (
      visit(candidate.message) ||
      visit(candidate.code) ||
      visit(candidate.cause)
    );
  };
  return visit(error);
}

/**
 * Fallback for the rare Bun TLS verifier failure that does not reproduce with
 * the platform verifier. It never disables verification: Node still validates
 * the chain and hostname normally.
 */
export async function fetchSessionServiceWithNode(
  url: URL,
  init: RequestInit,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    headers.connection = 'close';
    const request = httpsRequest(url, {
      method: init.method ?? 'GET',
      headers,
      signal: init.signal ?? undefined,
      agent: false,
    }, (response) => {
      const status = response.statusCode ?? 502;
      if (init.redirect === 'error' && status >= 300 && status < 400 && status !== 304) {
        response.resume();
        reject(new TypeError(`Unexpected redirect (HTTP ${status})`));
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else if (value !== undefined) responseHeaders.set(key, String(value));
      }
      // A conditional GET can return 304. Like native fetch, expose the ETag
      // and a null body (a stream, even an empty one, is invalid for 304).
      if (status === 304) {
        response.resume();
        resolve(new Response(null, { status, headers: responseHeaders }));
        return;
      }
      let stream: Readable = response;
      if (/\bgzip\b/i.test(String(response.headers['content-encoding'] ?? ''))) {
        stream = response.pipe(createGunzip());
        responseHeaders.delete('content-encoding');
        responseHeaders.delete('content-length');
      }
      resolve(new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
        status,
        headers: responseHeaders,
      }));
    });
    request.once('error', reject);
    const body = init.body;
    if (body == null) {
      request.end();
      return;
    }
    if (typeof body === 'string' || body instanceof Uint8Array) {
      request.end(body);
      return;
    }
    if (body instanceof ArrayBuffer) {
      request.end(new Uint8Array(body));
      return;
    }
    request.destroy(new TypeError('Unsupported Session Service request body for HTTPS fallback'));
  });
}

/**
 * Accepts already-serialized JSON strings or binary bytes in init.body.
 * Returns the original Response without consuming its body. Like native fetch,
 * injected transports must deliver HTTP-decompressed response bytes.
 */
export async function fetchSessionService(
  fetchImpl: SessionServiceFetch,
  url: URL,
  init: RequestInit,
  onSending?: (encodedBytes: number) => void,
): Promise<Response> {
  const directFetch = fetchImpl === globalThis.fetch;
  // 传入的全局 fetch 走本机代理设置（关闭代理时 micaFetch 就是原生 fetch）。
  const requestFetch: SessionServiceFetch = directFetch ? micaFetch : fetchImpl;
  const headers = new Headers(init.headers);
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
  headers.delete(MICA_WIRE_ENCODING_HEADER);
  let body = init.body;
  if (body != null) {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer))
      throw new TypeError('Session Service request body must be a string or binary bytes');
    const raw = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    const encoded = await encodeMicaWire(raw);
    body = encoded.body;
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (encoded.compressed) headers.set(MICA_WIRE_ENCODING_HEADER, MICA_WIRE_ENCODING_BR);
    if (headers.get('content-type')?.split(';')[0]?.trim() === 'application/json')
      headers.set('content-type', MICA_WIRE_JSON_TYPE);
  }
  init.signal?.throwIfAborted();
  onSending?.(body instanceof Uint8Array ? body.byteLength : 0);
  let response: Response;
  try {
    response = await requestFetch(url, { ...init, headers, body });
  } catch (error) {
    if (!directFetch || !isCertificateVerificationError(error)) throw error;
    try {
      response = await fetchSessionServiceWithNode(url, { ...init, headers, body });
    } catch (fallbackError) {
      if (!isCertificateVerificationError(fallbackError)) throw fallbackError;
      // A fresh connection avoids stale TLS session state and also picks up a
      // certificate chain that a proxy may have refreshed between attempts.
      await new Promise((resolve) => setTimeout(resolve, 150));
      response = await fetchSessionServiceWithNode(url, { ...init, headers, body });
    }
  }
  if (response.ok && response.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 2');
  }
  return response;
}

export async function readSessionServiceBytes(
  response: Response,
  options: SessionServiceReadOptions = {},
): Promise<Buffer<ArrayBuffer>> {
  if (response.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 2');
  }
  const compressed = response.headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR;
  const decode = async (raw: Uint8Array): Promise<Buffer<ArrayBuffer>> =>
    await decodeMicaWire(raw, compressed);
  const stream = response.body;
  if (!stream) return decode(new Uint8Array(await response.arrayBuffer()));
  const inactivityTimeoutMs = Math.max(1, options.inactivityTimeoutMs ?? DEFAULT_BODY_INACTIVITY_TIMEOUT_MS);
  const deadlineAt = options.timeoutMs === undefined
    ? undefined
    : performance.now() + Math.max(1, options.timeoutMs);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  let abortedError: unknown;
  let rejectAbort: ((reason: unknown) => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});
  const onAbort = () => {
    abortedError = options.signal?.reason ?? new DOMException('aborted', 'AbortError');
    void reader.cancel(abortedError).catch(() => {});
    rejectAbort?.(abortedError);
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (true) {
      if (abortedError !== undefined || options.signal?.aborted) {
        throw abortedError ?? options.signal?.reason ?? new DOMException('aborted', 'AbortError');
      }
      let waitMs = inactivityTimeoutMs;
      let timeoutKind: 'inactivity' | 'deadline' = 'inactivity';
      if (deadlineAt !== undefined) {
        const remaining = deadlineAt - performance.now();
        if (remaining <= 0) {
          throw new SessionServiceBodyTimeoutError('deadline', 'Response body deadline exceeded');
        }
        if (remaining < waitMs) {
          waitMs = remaining;
          timeoutKind = 'deadline';
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = reader.read().then(
        (result) => ({ kind: 'read' as const, result }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), waitMs);
      });
      const outcome = await (async () => {
        try {
          return await Promise.race([read, timeout, abortPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
      if (outcome.kind === 'timeout') {
        const message = timeoutKind === 'inactivity'
          ? `Response body stalled for ${Math.round(waitMs)}ms`
          : `Response body exceeded ${Math.round(waitMs)}ms deadline`;
        await reader.cancel().catch(() => {});
        throw new SessionServiceBodyTimeoutError(timeoutKind, message);
      }
      if (outcome.kind === 'error') throw outcome.error;
      if (outcome.result.done) break;
      const chunk = outcome.result.value;
      if (chunk && chunk.byteLength > 0) {
        chunks.push(chunk);
        receivedBytes += chunk.byteLength;
        options.onProgress?.(receivedBytes);
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // A cancelled read may still settle after the lock was released by cancel().
    }
  }
  const bytes = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Fetch has already removed HTTP Content-Encoding, even if the header remains.
  return decode(bytes);
}

export async function readSessionServiceJson<T = unknown>(
  response: Response,
  options: SessionServiceReadOptions = {},
): Promise<T> {
  return JSON.parse((await readSessionServiceBytes(response, options)).toString('utf8')) as T;
}
