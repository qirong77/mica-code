import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants as zlibConstants, gunzip } from 'node:zlib';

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
  headers.delete(MICA_WIRE_ENCODING_HEADER);
  let body = init.body;
  if (body != null) {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer))
      throw new TypeError('Session Service request body must be a string or binary bytes');
    const encoded = await encodeMicaWire(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
    body = encoded.body;
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (encoded.compressed) headers.set(MICA_WIRE_ENCODING_HEADER, MICA_WIRE_ENCODING_BR);
    if (headers.get('content-type')?.split(';')[0]?.trim() === 'application/json')
      headers.set('content-type', MICA_WIRE_JSON_TYPE);
  }
  init.signal?.throwIfAborted();
  const response = await fetchImpl(url, { ...init, headers, body });
  if (response.ok && response.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 2');
  }
  return response;
}

export async function readSessionServiceBytes(response: Response): Promise<Buffer<ArrayBuffer>> {
  if (response.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Session Service wire protocol mismatch: expected X-Mica-Wire: 2');
  }
  const compressed = response.headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR;
  return await decodeMicaWire(new Uint8Array(await response.arrayBuffer()), compressed);
}

export async function readSessionServiceJson<T = unknown>(response: Response): Promise<T> {
  return JSON.parse((await readSessionServiceBytes(response)).toString('utf8')) as T;
}
