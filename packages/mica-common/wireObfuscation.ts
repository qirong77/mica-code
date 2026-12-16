import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { createGunzip } from 'node:zlib';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { micaFetch } from './networkProxy.js';

export const MICA_WIRE_HEADER = 'x-mica-wire';
export const MICA_WIRE_VERSION = '1';
export const MICA_WIRE_JSON_TYPE = 'application/x-mica-json';
const KEY = Buffer.from('MICA', 'ascii');
const gzipAsync = promisify(gzip);
export const gunzipMicaWire = promisify(gunzip);

/** Fixed payload obfuscation, not encryption. The input is never modified. */
export function obfuscateMicaWire(input: Uint8Array): Buffer<ArrayBuffer> {
  const bytes = Buffer.from(input);
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= KEY[i % KEY.length]!;
  return bytes;
}

/** Obfuscate first; gzip, if worthwhile, is the outer HTTP content encoding. */
export async function encodeMicaWire(input: Uint8Array, allowGzip: boolean) {
  const body = obfuscateMicaWire(input);
  if (allowGzip && body.length >= 1024) {
    const compressed = await gzipAsync(body);
    if (compressed.length < body.length) return { body: compressed, gzip: true };
  }
  return { body, gzip: false };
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
      if (init.redirect === 'error' && status >= 300 && status < 400) {
        response.resume();
        reject(new TypeError(`Unexpected redirect (HTTP ${status})`));
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else if (value !== undefined) responseHeaders.set(key, String(value));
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
  const headers = new Headers(init.headers);
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
  headers.set('accept-encoding', 'gzip');
  let body = init.body;
  if (body != null) {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer))
      throw new TypeError('Session Service request body must be a string or binary bytes');
    const encoded = await encodeMicaWire(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes, true);
    body = encoded.body;
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (encoded.gzip) headers.set('content-encoding', 'gzip');
    if (headers.get('content-type')?.split(';')[0]?.trim() === 'application/json')
      headers.set('content-type', MICA_WIRE_JSON_TYPE);
  }
  init.signal?.throwIfAborted();
  onSending?.(body instanceof Uint8Array ? body.byteLength : 0);
  const directFetch = fetchImpl === globalThis.fetch;
  // 传入的全局 fetch 走本机代理设置（关闭代理时 micaFetch 就是原生 fetch）。
  const requestFetch: SessionServiceFetch = directFetch ? micaFetch : fetchImpl;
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
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 1');
  }
  return response;
}

export async function readSessionServiceBytes(response: Response): Promise<Buffer<ArrayBuffer>> {
  if (response.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 1');
  }
  // Fetch has already removed HTTP Content-Encoding, even if the header remains.
  return obfuscateMicaWire(new Uint8Array(await response.arrayBuffer()));
}

export async function readSessionServiceJson<T = unknown>(response: Response): Promise<T> {
  return JSON.parse((await readSessionServiceBytes(response)).toString('utf8')) as T;
}
