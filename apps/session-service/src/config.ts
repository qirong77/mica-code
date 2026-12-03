import { resolve } from 'node:path';
import { JSON_LIMIT } from './application/ports.js';

export interface SessionServiceConfig {
  dataRoot: string;
  host: string;
  port: number;
  userId: string;
  token: string;
  maxBodyBytes: number;
  objectMaxBodyBytes: number;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): SessionServiceConfig {
  const host = env.HOST || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !env.MICA_SESSION_SERVICE_TOKEN)
    throw new Error('Non-loopback listener requires a token');
  return {
    dataRoot: resolve(env.DATA_ROOT || './data'),
    host,
    // 与桌面运行时（默认 8887）和上游（8787）都错开：本地起服务端时不会互相顶掉。
    port: positiveInteger(env.PORT, 9887, 'PORT'),
    userId: env.USER_ID || 'demo-user',
    token: env.MICA_SESSION_SERVICE_TOKEN || '',
    maxBodyBytes: positiveInteger(env.MAX_BODY_BYTES, JSON_LIMIT, 'MAX_BODY_BYTES'),
    objectMaxBodyBytes: positiveInteger(env.OBJECT_MAX_BODY_BYTES, 64 * 1024 * 1024, 'OBJECT_MAX_BODY_BYTES'),
  };
}
