import { gzipSync } from 'node:zlib';
import {
  decodeMicaWire,
  encodeMicaWire,
  obfuscateMicaWire,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_HEADER,
  MICA_WIRE_JSON_TYPE,
  MICA_WIRE_VERSION,
} from './wireObfuscation.js';
import { describe, expect, it } from 'vitest';

export function micaWireJsonResponse(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
  headers.set('content-type', MICA_WIRE_JSON_TYPE);
  return new Response(obfuscateMicaWire(Buffer.from(JSON.stringify(value))), { ...init, headers });
}
export async function readMicaWireRequestJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  if (request.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) throw new Error('Expected a Mica wire request');
  const body = Buffer.from(await request.arrayBuffer());
  const gzipped = request.headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR;
  return JSON.parse((await decodeMicaWire(body, gzipped, 16 * 1024 * 1024)).toString('utf8')) as T;
}
describe('Mica wire protocol', () => {
  it('uses fixed MICA XOR and bounds gzip expansion', async () => {
    expect(obfuscateMicaWire(Buffer.from('MICA'))).toEqual(Buffer.from([0, 0, 0, 0]));
    const encoded = await encodeMicaWire(Buffer.from('x'.repeat(32 * 1024)));
    expect(encoded.compressed).toBe(true);
    await expect(decodeMicaWire(encoded.body, true, 1024)).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
  });

  it('compresses plaintext before obfuscating: round-trips and beats XOR-first gzip', async () => {
    const json = Buffer.from(JSON.stringify({
      messages: Array.from({ length: 80 }, (_, index) => ({
        index,
        role: index % 2 ? 'assistant' : 'toolResult',
        kind: 'message',
        parts: [{ partType: 'text', inlinePayload: `重复的正文内容-${'x'.repeat(200)}-${index % 5}`, compressible: true }],
      })),
    }));
    const encoded = await encodeMicaWire(json);
    expect(encoded.compressed).toBe(true);
    expect((await decodeMicaWire(encoded.body, true)).equals(json)).toBe(true);
    // 旧顺序（先 XOR 再 gzip）会因为 4 字节循环错位明显更大；新顺序至少小 20%。
    const legacySize = gzipSync(obfuscateMicaWire(json)).byteLength;
    expect(encoded.body.byteLength).toBeLessThan(legacySize * 0.8);
  });

  it('small payloads stay obfuscated without gzip', async () => {
    const json = Buffer.from('{"ok":true}');
    const encoded = await encodeMicaWire(json);
    expect(encoded.compressed).toBe(false);
    expect(encoded.body.equals(json)).toBe(false);
    expect((await decodeMicaWire(encoded.body, false)).toString('utf8')).toBe('{"ok":true}');
  });
});
