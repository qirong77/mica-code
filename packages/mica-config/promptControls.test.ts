import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, reloadConfig } from './configStore.js';
import { resetSettingsTransport, setSettingsTransport } from './settingsClient.js';
import { normalizePromptControls, readPromptControls, writePromptControls } from './promptControls.js';
const empty = () => ({ version: 1 as const, disabledPlugins: [], sections: {} });
let data: any;
beforeEach(() => { data = {}; process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:1'; setSettingsTransport(async (input, init) => { const key = String(input).split('/').pop()!; if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)); data[key] = { revision: (data[key]?.revision ?? 0) + 1, value: body.value }; return new Response(JSON.stringify({ ok: true, data: { key, ...data[key] } })); } return new Response(JSON.stringify({ ok: true, data: { key, revision: data[key]?.revision ?? 0, value: data[key]?.value ?? null } })); }); });
afterEach(() => { resetSettingsTransport(); delete process.env.MICA_SESSION_SERVICE_URL; });
describe('prompt controls', () => { it('reads and writes through settings', async () => { await reloadConfig(); expect(readPromptControls()).toEqual(empty()); const value = await writePromptControls({ ...empty(), disabledPlugins: ['notes'] }); expect(value.disabledPlugins).toEqual(['notes']); expect(readPromptControls()).toEqual(value); }); it('keeps validation', async () => { await loadConfig(); expect(() => normalizePromptControls({ ...empty(), sections: { system: {} } })).toThrow(/read-only/); await expect(writePromptControls({ ...empty(), sections: { role: { content: 'x'.repeat(200001) } } })).rejects.toThrow(/200000/); }); });
