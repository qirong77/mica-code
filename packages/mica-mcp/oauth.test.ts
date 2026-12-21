import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpOAuthProvider } from './oauth.js';

const providers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()));
});

describe('MCP OAuth provider', () => {
  it('creates a localhost PKCE callback and receives an authorization code', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mica-mcp-oauth-'));
    const storePath = join(home, 'oauth.json');
    const opened: URL[] = [];
    const provider = await createMcpOAuthProvider({
      serverName: 'demo',
      serverUrl: 'https://mcp.example.test/mcp',
      storePath,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    providers.push(provider);

    expect(String(provider.redirectUrl)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/oauth\/callback$/);
    const state = await provider.state?.();
    const authorization = new URL('https://auth.example.test/authorize');
    authorization.searchParams.set('state', String(state));
    await provider.redirectToAuthorization(authorization);
    expect(opened).toEqual([authorization]);

    const callback = new URL(String(provider.redirectUrl));
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', String(state));
    await fetch(callback);
    await expect(provider.waitForAuthorization()).resolves.toBe('test-code');
  });

  it('persists client information and tokens outside the MCP config document', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mica-mcp-oauth-'));
    const storePath = join(home, 'oauth.json');
    const provider = await createMcpOAuthProvider({
      serverName: 'demo',
      serverUrl: 'https://mcp.example.test/mcp',
      storePath,
      openExternal: () => undefined,
    });
    providers.push(provider);
    await provider.saveClientInformation?.({ client_id: 'client-1', client_secret: 'secret-1' });
    await provider.saveTokens({ access_token: 'access-1', token_type: 'bearer', refresh_token: 'refresh-1' });
    await provider.close();
    providers.splice(providers.indexOf(provider), 1);

    const restored = await createMcpOAuthProvider({
      serverName: 'demo',
      serverUrl: 'https://mcp.example.test/mcp',
      storePath,
      openExternal: () => undefined,
    });
    providers.push(restored);
    expect(await restored.clientInformation()).toMatchObject({ client_id: 'client-1' });
    expect(await restored.tokens()).toMatchObject({ access_token: 'access-1' });
  });
});
