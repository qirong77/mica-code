import { vi } from 'vitest';
import { setSettingsTransport } from './settingsClient.js';
import { micaWireJsonResponse, readMicaWireRequestJson } from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';

export { seedLocalSettings } from './localSettings.js';

export function fakeSettings() {
  const rows = new Map<string, { revision: number; value: unknown }>();
  let nextFailure = false;
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    const key = url.pathname.split('/').at(-1)!;
    const previous = rows.get(key) ?? { revision: 0, value: null };
    if (init.method !== 'PUT') return micaWireJsonResponse({ ok: true, data: { key, ...previous } });
    if (nextFailure) {
      nextFailure = false;
      return micaWireJsonResponse({ ok: false, error: { code: 'unavailable' } }, { status: 503 });
    }
    const { expectedRevision, value } = await readMicaWireRequestJson<{ expectedRevision?: number; value: unknown }>(new Request(url, init));
    if (expectedRevision !== undefined && expectedRevision !== previous.revision) {
      return micaWireJsonResponse({ ok: false, error: { code: 'revision_conflict', details: { revision: previous.revision } } }, { status: 409 });
    }
    const next = { revision: previous.revision + 1, value };
    rows.set(key, next);
    return micaWireJsonResponse({ ok: true, data: { key, ...next } });
  });
  vi.stubEnv('MICA_SESSION_SERVICE_URL', 'http://127.0.0.1:1');
  vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'test-token');
  vi.stubEnv('OPENAI_API_KEY', '');
  setSettingsTransport(transport);
  return { rows, transport, failNextWrite: () => { nextFailure = true; } };
}
