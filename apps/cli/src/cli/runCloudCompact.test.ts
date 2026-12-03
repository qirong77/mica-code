import { describe, expect, it, vi } from 'vitest';
import { runCloudCompact } from './runCloudCompact.js';

describe('runCloudCompact', () => {
  it('uses detail, lease, compact without messageIds, then releases', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const data = calls.length === 1 ? { revision: 7 } : calls.length === 2 ? { id: 'lease-1' } : { revision: 8 };
      return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await runCloudCompact({
      sessionId: 's-1',
      serviceUrl: 'https://cloud.example/',
      token: 'secret',
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, sessionId: 's-1', mode: 'cloud' });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/v1/sessions/s-1',
      '/v1/sessions/s-1/lease',
      '/v1/sessions/s-1/compact',
      '/v1/sessions/s-1/lease',
    ]);
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ ownerId: expect.any(String) });
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({ leaseId: 'lease-1', expectedRevision: 7 });
    expect(JSON.parse(String(calls[3]!.init?.body))).toEqual({ action: 'release', leaseId: 'lease-1' });
    expect(calls[2]!.init?.headers).toMatchObject({ authorization: 'Bearer secret' });
  });

  it('rejects insecure non-loopback URLs and does not fetch', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await expect(runCloudCompact({ sessionId: 's', serviceUrl: 'http://cloud.example', fetchImpl })).rejects.toThrow(
      /https/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
