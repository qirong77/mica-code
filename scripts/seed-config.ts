#!/usr/bin/env bun
/**
 * 把一份配置 JSON 写进某个账号的 app_settings['config']。
 *
 * 配置是云端账号的一份文档，不是本机文件：新账号开通、换机器、或者把一份手工维护的
 * 配置搬进新环境时用它，而不是在本地再造一份 config.json。
 *
 * 用法：
 *   MICA_SESSION_SERVICE_URL=http://127.0.0.1:9877 \
 *   MICA_SESSION_SERVICE_TOKEN=... \
 *     bun scripts/seed-config.ts <config.json> [--label <账号说明>]
 *
 * 只打印结构摘要（provider id、默认模型、revision），不打印 api_key。
 */
import { readFileSync } from 'node:fs';

const base = process.env.MICA_SESSION_SERVICE_URL;
const token = process.env.MICA_SESSION_SERVICE_TOKEN ?? '';
if (!base) {
  console.error('MICA_SESSION_SERVICE_URL is required');
  process.exit(2);
}

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith('--'));
if (!file) {
  console.error('usage: bun scripts/seed-config.ts <config.json> [--label <text>]');
  process.exit(2);
}

const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
  console.error(`${file} must contain a JSON object`);
  process.exit(2);
}
const document = raw as Record<string, unknown>;

function headers(): HeadersInit {
  return token
    ? { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    : { 'content-type': 'application/json' };
}

async function call(path: string, init?: RequestInit): Promise<{ revision: number; value: unknown }> {
  const response = await fetch(new URL(path, base), { ...init, headers: headers() });
  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; data?: { revision?: number; value?: unknown }; error?: { message?: string; code?: string } }
    | null;
  if (!response.ok || payload?.ok !== true || !payload.data) {
    const detail = payload?.error?.message ?? `HTTP ${response.status}`;
    throw new Error(`settings request failed: ${detail}`);
  }
  return { revision: payload.data.revision ?? 0, value: payload.data.value ?? null };
}

const current = await call('v1/settings/config');
const written = await call('v1/settings/config', {
  method: 'PUT',
  body: JSON.stringify({ value: document, expectedRevision: current.revision }),
});

const providers = Array.isArray(document.providers) ? (document.providers as Record<string, unknown>[]) : [];
const defaults = document.defaultModel as { provider?: string; model?: string; effort?: string } | undefined;
console.log(
  JSON.stringify(
    {
      ok: true,
      revision: { before: current.revision, after: written.revision },
      providers: providers.map((provider) => ({
        id: provider.id,
        disabled: provider.disabled === true,
        models: Array.isArray(provider.models) ? provider.models.length : 0,
        hasKey: typeof provider.api_key === 'string' && provider.api_key.length > 0,
      })),
      defaultModel: defaults ? { provider: defaults.provider, model: defaults.model, effort: defaults.effort } : null,
      mcpServers: document.mcpServers && typeof document.mcpServers === 'object' ? Object.keys(document.mcpServers).length : 0,
    },
    null,
    2,
  ),
);
