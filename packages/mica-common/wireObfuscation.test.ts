import { describe, expect, it } from 'vitest';
import {
  decodeMicaWire,
  encodeMicaWire,
  fetchSessionService,
  MICA_WIRE_HEADER,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_VERSION,
  readSessionServiceJson,
  SessionServiceBodyTimeoutError,
  isCertificateVerificationError,
  obfuscateMicaWire,
  readSessionServiceBytes,
} from './wireObfuscation.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function slowWireResponse(bytes: Uint8Array, chunkSize: number, chunkDelayMs: number): Response {
  return new Response(new ReadableStream({
    async start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        if (offset > 0) await delay(chunkDelayMs);
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  }), {
    headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
  });
}

describe('Session Service TLS error classification', () => {
  it('recognizes certificate failures through wrapped causes', () => {
    expect(
      isCertificateVerificationError(
        new Error('fetch failed', {
          cause: new Error('unknown certificate verification error'),
        }),
      ),
    ).toBe(true);
    expect(isCertificateVerificationError(new Error('socket reset'))).toBe(false);
  });
});

describe('Session Service body reads', () => {
  it('does not cut off a slow body while chunks keep arriving', async () => {
    const payload = new TextEncoder().encode('a slow but healthy response body');
    const response = slowWireResponse(obfuscateMicaWire(payload), 4, 8);
    const bytes = await readSessionServiceBytes(response, { inactivityTimeoutMs: 30 });
    expect(Buffer.from(bytes).toString('utf8')).toBe('a slow but healthy response body');
  });

  it('fails when a response body stops making progress', async () => {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
    }), {
      headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
    });
    await expect(readSessionServiceBytes(response, { inactivityTimeoutMs: 20 }))
      .rejects.toBeInstanceOf(SessionServiceBodyTimeoutError);
  });

  it('honors a hard deadline when the body keeps trickling', async () => {
    const response = slowWireResponse(new Uint8Array(64), 2, 5);
    await expect(readSessionServiceBytes(response, {
      inactivityTimeoutMs: 100,
      timeoutMs: 15,
    })).rejects.toMatchObject({ kind: 'deadline' });
  });
});

describe('Session Service wire v2 (brotli before obfuscation, no v1)', () => {
  it('reads a brotli v2 response and keeps small v2 bodies XOR-masked', async () => {
    const payload = { ok: true, data: { text: '会话正文'.repeat(2000) } };
    const json = Buffer.from(JSON.stringify(payload));
    const encoded = await encodeMicaWire(json);
    expect(encoded.compressed).toBe(true);
    expect((await decodeMicaWire(encoded.body, true)).equals(json)).toBe(true);
    const response = new Response(new Uint8Array(encoded.body), {
      headers: {
        [MICA_WIRE_HEADER]: MICA_WIRE_VERSION,
        [MICA_WIRE_ENCODING_HEADER]: MICA_WIRE_ENCODING_BR,
      },
    });
    expect(await readSessionServiceJson(response)).toEqual(payload);

    const small = await encodeMicaWire(Buffer.from('{"ok":true}'));
    expect(small.compressed).toBe(false);
    expect(small.body.equals(Buffer.from('{"ok":true}'))).toBe(false);
    const smallResponse = new Response(new Uint8Array(small.body), {
      headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
    });
    expect(await readSessionServiceJson(smallResponse)).toEqual({ ok: true });
  });

  it('sends wire v2 requests with brotli-before-XOR and rejects v1 responses', async () => {
    const seen: { version: string | null; encoding: string | null; body: Uint8Array }[] = [];
    const fetchImpl = async (_url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      seen.push({
        version: headers.get(MICA_WIRE_HEADER),
        encoding: headers.get(MICA_WIRE_ENCODING_HEADER),
        body: new Uint8Array(init.body as Uint8Array),
      });
      return new Response(obfuscateMicaWire(Buffer.from(JSON.stringify({ ok: true, data: { wire: 2 } }))), {
        status: 200,
        headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION },
      });
    };
    const url = new URL('https://cloud.example.test/v1/sessions');
    const body = JSON.stringify({ hello: 'world', filler: 'x'.repeat(4096) });
    const response = await fetchSessionService(fetchImpl, url, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    expect(await readSessionServiceJson(response)).toEqual({ ok: true, data: { wire: 2 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.version).toBe(MICA_WIRE_VERSION);
    expect(seen[0]!.encoding).toBe(MICA_WIRE_ENCODING_BR);
    const decoded = await decodeMicaWire(seen[0]!.body, true);
    expect(decoded.toString('utf8')).toBe(body);

    // 只认 v1 的旧响应（头不是 2）直接报协议不匹配，不做兼容
    const legacyResponse = new Response(obfuscateMicaWire(Buffer.from('{"ok":true}')), {
      status: 200,
      headers: { [MICA_WIRE_HEADER]: '1' },
    });
    await expect(readSessionServiceJson(legacyResponse)).rejects.toThrow('expected X-Mica-Wire: 2');
  });
});
