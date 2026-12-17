import { describe, expect, it } from 'vitest';
import {
  MICA_WIRE_HEADER,
  MICA_WIRE_VERSION,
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
