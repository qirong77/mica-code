import { describe, expect, it } from 'vitest';
import { expandMcpEnv, normalizeMcpServers } from './config.js';

describe('expandMcpEnv', () => {
  it('expands variables and defaults', () => {
    expect(expandMcpEnv('http://127.0.0.1:${PORT:-8787}', { PORT: '9123' })).toBe('http://127.0.0.1:9123');
    expect(expandMcpEnv('${MISSING:-fallback}', {})).toBe('fallback');
    expect(expandMcpEnv('${MISSING}', {})).toBe('');
  });
});
describe('normalizeMcpServers', () => {
  it('reads mcpServers from the loaded config document and expands HTTP values', () => {
    expect(normalizeMcpServers({ browser: { type: 'http', url: 'http://127.0.0.1:${PORT}', headers: { x: '${OWNER}' } } }, { PORT: '1', OWNER: 's' })).toEqual({ browser: { type: 'http', url: 'http://127.0.0.1:1', headers: { x: 's' } } });
  });
  it('does not expand stdio fields', () => {
    expect(normalizeMcpServers({ stdio: { command: 'npx', args: ['${X}'] } }, {})).toEqual({ stdio: { command: 'npx', args: ['${X}'] } });
  });
});
