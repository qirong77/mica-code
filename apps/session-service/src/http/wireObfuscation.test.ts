import { encodeMicaWire, gunzipMicaWire, obfuscateMicaWire, MICA_WIRE_HEADER, MICA_WIRE_JSON_TYPE, MICA_WIRE_VERSION } from './wireObfuscation.js';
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
  const bytes = request.headers.get('content-encoding') === 'gzip' ? await gunzipMicaWire(body, { maxOutputLength: 16 * 1024 * 1024 }) : body;
  return JSON.parse(obfuscateMicaWire(bytes).toString('utf8')) as T;
}
describe('Mica wire protocol', () => {
  it('uses fixed MICA XOR and bounds gzip expansion', async () => {
    expect(obfuscateMicaWire(Buffer.from('MICA'))).toEqual(Buffer.from([0, 0, 0, 0]));
    const encoded = await encodeMicaWire(Buffer.from('x'.repeat(32 * 1024)), true);
    expect(encoded.gzip).toBe(true);
    await expect(gunzipMicaWire(encoded.body, { maxOutputLength: 1024 })).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
  });
});
