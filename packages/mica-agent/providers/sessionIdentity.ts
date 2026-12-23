import { createHash } from 'node:crypto';
import type { ModelClientOptions } from './types.js';

/** OpenAI Responses / Codex gateways bind requests to a conversation through this header. */
export const PROVIDER_SESSION_HEADER = 'session-id';

/**
 * Derived session ids must not expose the raw Mica session id: gateways only need a stable
 * opaque value, and Mica session ids also appear in local storage paths and session lists.
 */
export function deriveProviderSessionId(sessionId: string | undefined): string | undefined {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!raw) return undefined;
  return createHash('sha256').update(`mica-session-id:${raw}`).digest('hex');
}

/** Resolve one request's session id; a resolver keeps the value current after resume/new. */
export function resolveProviderSessionId(value: ModelClientOptions['sessionId']): string | undefined {
  let raw: unknown;
  try {
    raw = typeof value === 'function' ? value() : value;
  } catch {
    return undefined;
  }
  return deriveProviderSessionId(typeof raw === 'string' ? raw : undefined);
}

/**
 * Explicit session / thread headers belong to the user's provider configuration (for example
 * OpenCode Go's `x-opencode-session`). Never replace or duplicate that decision with ours.
 */
function hasExplicitSessionHeader(headers: Headers): boolean {
  for (const name of headers.keys()) {
    // A session token or trace header isn't a conversation identity.
    if (name === 'x-codex-conversation-id' || /(?:^|[-_])(?:session|thread)(?:[-_]id)?$/i.test(name)) return true;
  }
  return false;
}

/**
 * Attach the Responses session header to one actual HTTP attempt. Returned init preserves every
 * existing header, including provider-configured headers and the SDK's own defaults.
 */
export function attachProviderSessionHeader(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  sessionId: string | undefined,
): Parameters<typeof fetch>[1] {
  if (!sessionId) return init;
  const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  const headers = new Headers(source);
  if (hasExplicitSessionHeader(headers)) return init;
  headers.set(PROVIDER_SESSION_HEADER, sessionId);
  return { ...init, headers };
}
