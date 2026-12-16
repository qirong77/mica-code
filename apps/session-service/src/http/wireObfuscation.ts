import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

export const MICA_WIRE_HEADER = 'x-mica-wire';
export const MICA_WIRE_VERSION = '1';
export const MICA_WIRE_JSON_TYPE = 'application/x-mica-json';
const KEY = Buffer.from('MICA', 'ascii');
const gzipAsync = promisify(gzip);
export const gunzipMicaWire = promisify(gunzip);

/** Fixed payload obfuscation, not encryption. The input is never modified. */
export function obfuscateMicaWire(input: Uint8Array): Buffer<ArrayBuffer> {
  const bytes = Buffer.from(input);
  // 4-byte XOR per step: the key repeats every 4 bytes, so 32-bit words XOR
  // with the same little-endian key word. 20MB responses drop from ~20M
  // interpreted iterations to ~5M.
  const key = KEY.readUInt32LE(0);
  const length = bytes.length;
  let index = 0;
  for (; index + 4 <= length; index += 4) {
    bytes.writeUInt32LE((bytes.readUInt32LE(index) ^ key) >>> 0, index);
  }
  for (; index < length; index += 1) bytes[index]! ^= KEY[index & 3]!;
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

/**
 * Accepts already-serialized JSON strings or binary bytes in init.body.
 * Returns the original Response without consuming its body. Like native fetch,
 * injected transports must deliver HTTP-decompressed response bytes.
 */
export async function fetchSessionService(
  fetchImpl: SessionServiceFetch,
  url: URL,
  init: RequestInit,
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
  const response = await fetchImpl(url, { ...init, headers, body });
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
