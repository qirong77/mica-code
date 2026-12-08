export const MICA_CLIENT_VERSION_HEADER = 'x-mica-client-version';
export const MICA_SERVER_VERSION_HEADER = 'x-mica-server-version';

export function sessionServiceVersion(): string {
  return (
    process.env.MICA_SERVICE_VERSION?.trim() ||
    process.env.MICA_VERSION?.trim() ||
    'dev'
  ).slice(0, 200);
}
