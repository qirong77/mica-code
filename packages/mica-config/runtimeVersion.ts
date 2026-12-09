declare const __MICA_CLIENT_VERSION__: string | undefined;

export const MICA_CLIENT_VERSION_HEADER = 'x-mica-client-version';
export const MICA_MACHINE_ID_HEADER = 'x-mica-machine-id';

let cachedVersion: string | undefined;

/**
 * Human-readable build identity for Session Service requests. The desktop
 * bundle injects a git-derived build version; CLI sets the env var from its
 * compiled build metadata before it can issue requests.
 */
export function micaClientVersion(): string {
  if (cachedVersion) return cachedVersion;
  const configured = [
    process.env.MICA_CLIENT_VERSION,
    process.env.MICA_DESKTOP_CLI_VERSION,
    process.env.MICA_VERSION,
    typeof __MICA_CLIENT_VERSION__ === 'string' ? __MICA_CLIENT_VERSION__ : undefined,
  ]
    .map((value) => value?.trim())
    .find(Boolean);
  cachedVersion = (configured || 'dev').slice(0, 200);
  return cachedVersion;
}
