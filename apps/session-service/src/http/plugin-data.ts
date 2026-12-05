import type { PluginDataKind, PluginDataRepository } from '../storage/plugin-data.js';
import { invalid } from '../application/ports.js';

export type { PluginDataRepository };
interface Route {
  sessionId: string;
  pluginId: string;
  kind: PluginDataKind;
}
export function pluginDataRoute(path: string): Route | undefined {
  const match = /^\/v1\/sessions\/([^/]+)\/plugins\/([^/]+)\/(state|overrides)$/.exec(path);
  if (!match) return undefined;
  try {
    return {
      sessionId: decodeURIComponent(match[1]!),
      pluginId: decodeURIComponent(match[2]!),
      kind: match[3] as PluginDataKind,
    };
  } catch {
    throw invalid('Malformed plugin data path');
  }
}
export async function putPluginData(
  store: PluginDataRepository,
  body: Record<string, unknown>,
  { sessionId, pluginId, kind }: Route,
) {
  if (Object.keys(body).some((key) => key !== 'value' && key !== 'expectedVersion'))
    throw invalid('Unexpected plugin data field');
  if (!Object.hasOwn(body, 'value')) throw invalid('value is required');
  if (
    typeof body.expectedVersion !== 'number' ||
    !Number.isSafeInteger(body.expectedVersion) ||
    body.expectedVersion < 0
  )
    throw invalid('expectedVersion must be a non-negative integer');
  return await store.put(sessionId, pluginId, kind, body.value, body.expectedVersion);
}
