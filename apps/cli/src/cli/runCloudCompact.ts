import { ensureSessionServiceRegistered, sessionServiceAuthHeaders, sessionServiceBaseUrl, sessionServiceConnection } from '@packages/mica-config/sessionServiceConfig.js';
import { randomUUID } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 10_000;

type CloudCompactResult = { ok: boolean; sessionId: string; mode: 'cloud'; revision?: number; error?: string };

type FetchLike = typeof fetch;

function endpoint(base: URL, path: string): string {
  return new URL(path.replace(/^\//, ''), base).toString();
}

async function requestJson(fetchImpl: FetchLike, url: string, init: RequestInit, signal?: AbortSignal): Promise<any> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException('Request timed out', 'TimeoutError')),
    REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    const text = await response.text();
    let body: any = undefined;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const message = body?.error?.message ?? body?.message ?? `Session service request failed (${response.status})`;
      throw new Error(message);
    }
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The deliberately narrow cloud-only implementation for --tool-results-only. */
export async function runCloudCompact(options: {
  sessionId: string;
  signal?: AbortSignal;
  serviceUrl?: string;
  token?: string;
  fetchImpl?: FetchLike;
}): Promise<CloudCompactResult> {
  const config = sessionServiceConnection(options.serviceUrl, options.token);
  const base = sessionServiceBaseUrl(config);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { 'content-type': 'application/json', ...sessionServiceAuthHeaders(config) };
  const path = `/v1/sessions/${encodeURIComponent(options.sessionId)}`;
  let leaseId: string | undefined;
  try {
    await ensureSessionServiceRegistered(config, fetchImpl);
    const detail = await requestJson(fetchImpl, endpoint(base, path), { method: 'GET', headers }, options.signal);
    const revision = detail?.data?.revision;
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new Error('Session service returned an invalid revision');
    const ownerId = randomUUID();
    const lease = await requestJson(
      fetchImpl,
      endpoint(base, `${path}/lease`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ ownerId }),
      },
      options.signal,
    );
    leaseId = lease?.data?.id;
    if (typeof leaseId !== 'string' || !leaseId) throw new Error('Session service returned an invalid lease id');
    const compact = await requestJson(
      fetchImpl,
      endpoint(base, `${path}/compact`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ leaseId, expectedRevision: revision }),
      },
      options.signal,
    );
    const next = compact?.data?.revision;
    if (!Number.isSafeInteger(next) || next <= revision)
      throw new Error('Service did not confirm a committed revision');
    return { ok: true, sessionId: options.sessionId, mode: 'cloud', revision: next };
  } catch (error) {
    return {
      ok: false,
      sessionId: options.sessionId,
      mode: 'cloud',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (leaseId) {
      try {
        await requestJson(
          fetchImpl,
          endpoint(base, `${path}/lease`),
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ action: 'release', leaseId }),
          },
          // Release is a finally action: an aborted compact must not leave a
          // server-side lease behind. It still has the normal request timeout.
        );
      } catch {
        // The compact result is more useful than masking it with release failure.
      }
    }
  }
}
