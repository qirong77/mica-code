import { randomUUID } from 'node:crypto';
import { logger } from '@packages/mica-diagnostics/index.js';

const log = logger('session-cloud');

/** One attempt. Never log URLs, payloads, query strings or caller-supplied identifiers. */
export function timeCloudRequest(method: string, path: string) {
  const trace = randomUUID();
  const start = performance.now();
  let sent: number | undefined;
  let received: number | undefined;
  let inputBytes = 0;
  let outputBytes: number | undefined;
  let status: number | undefined;
  let finished = false;
  return {
    trace,
    sending(bytes: number) {
      sent = performance.now();
      inputBytes = bytes;
    },
    headers(response: Response) {
      received = performance.now();
      status = response.status;
    },
    progress(bytes: number) {
      outputBytes = bytes;
    },
    finish(bodyFailed = false) {
      if (finished) return;
      finished = true;
      const end = performance.now();
      if (!bodyFailed && end - start < 1000 && status !== undefined && status < 400) return;
      const route = path.split('?')[0]!
        .replace(/^v1\/sessions\/(?!running$|search$)[^/]+/, 'v1/sessions/:id')
        .replace(/^v1\/objects\/[^/]+/, 'v1/objects/:hash');
      log.info('request-timing', {
        trace, method, route, status, bodyFailed, inputBytes, elapsedMs: Math.round(end - start),
        ...(outputBytes === undefined ? {} : { outputBytes }),
        prepareMs: sent === undefined ? undefined : Math.round(sent - start),
        headersMs: sent === undefined || received === undefined ? undefined : Math.round(received - sent),
        bodyMs: received === undefined ? undefined : Math.round(end - received),
      });
    },
  };
}
