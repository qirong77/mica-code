import {
  decodeMicaWireRequestBody,
  MICA_WIRE_HEADER,
  MICA_WIRE_JSON_TYPE,
  MICA_WIRE_VERSION,
  obfuscateMicaWire,
} from './wireObfuscation.js';

export function micaWireJsonResponse(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
  headers.set('content-type', MICA_WIRE_JSON_TYPE);
  return new Response(obfuscateMicaWire(Buffer.from(JSON.stringify(value))), { ...init, headers });
}

export async function readMicaWireRequestJson<T = Record<string, unknown>>(request: Request): Promise<T> {
  if (request.headers.get(MICA_WIRE_HEADER) !== MICA_WIRE_VERSION) throw new Error('Expected a Mica wire request');
  const body = Buffer.from(await request.arrayBuffer());
  const bytes = await decodeMicaWireRequestBody(body, request.headers);
  return JSON.parse(bytes.toString('utf8')) as T;
}
