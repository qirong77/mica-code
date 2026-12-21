import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { platform } from 'node:os';
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type { McpOAuthServerConfig } from './config.js';

type StoredOAuthSession = {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
};

type StoredOAuthFile = Record<string, StoredOAuthSession>;

export type McpOAuthProvider = OAuthClientProvider & {
  waitForAuthorization(signal?: AbortSignal): Promise<string>;
  close(): Promise<void>;
};

export type McpOAuthProviderOptions = {
  serverName: string;
  serverUrl: string;
  config?: McpOAuthServerConfig;
  storePath?: string;
  openExternal?: (url: URL) => void | Promise<void>;
  callbackTimeoutMs?: number;
};

const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_STORE_PATH = resolveMicaHomePath('mcp', 'oauth.json');

/**
 * Create an OAuth provider for one MCP server.
 *
 * The MCP SDK deliberately leaves browser callbacks and token persistence to the
 * host application. Mica uses a localhost PKCE callback and stores the resulting
 * client registration/tokens in a mode-600 file outside `settings://config` so a
 * cloud settings sync never copies credentials between machines.
 */
export async function createMcpOAuthProvider(options: McpOAuthProviderOptions): Promise<McpOAuthProvider> {
  const storePath = options.storePath || DEFAULT_STORE_PATH;
  const key = oauthStoreKey(options.serverUrl);
  const store = await readOAuthStore(storePath);
  const callback = await createCallbackServer(options.serverName, options.callbackTimeoutMs);
  let expectedState = '';
  let closed = false;
  let pending: Promise<string> | undefined;
  let pendingResolve: ((code: string) => void) | undefined;
  let pendingReject: ((error: Error) => void) | undefined;
  let callbackResult: { code?: string; error?: Error } | undefined;

  const persist = async (next: StoredOAuthSession) => {
    store[key] = next;
    await writeOAuthStore(storePath, store);
  };

  const rejectPending = (error: Error) => {
    pendingReject?.(error);
    pending = undefined;
    pendingResolve = undefined;
    pendingReject = undefined;
  };

  callback.onRequest = (request, response) => {
    const parsed = parseCallbackRequest(request);
    if (parsed.kind === 'ignored') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    if (parsed.state && expectedState && parsed.state !== expectedState) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      response.end(callbackHtml('Authorization failed', 'The OAuth state did not match. You can close this window.'));
      rejectPending(new Error('MCP OAuth callback state did not match'));
      return;
    }
    if (parsed.error) {
      const error = new Error(`MCP OAuth authorization failed: ${parsed.error}`);
      callbackResult = { error };
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      response.end(callbackHtml('Authorization failed', parsed.error));
      rejectPending(error);
      return;
    }
    if (!parsed.code) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      response.end(callbackHtml('Authorization failed', 'No authorization code was returned.'));
      return;
    }
    callbackResult = { code: parsed.code };
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(callbackHtml('Authorization complete', 'You can close this window and return to Mica.'));
    pendingResolve?.(parsed.code);
    pending = undefined;
    pendingResolve = undefined;
    pendingReject = undefined;
  };

  const provider: McpOAuthProvider = {
    redirectUrl: callback.url,
    clientMetadataUrl: options.config?.clientMetadataUrl,
    clientMetadata: {
      client_name: 'Mica Code',
      redirect_uris: [callback.url],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      ...(options.config?.scope ? { scope: options.config.scope } : { scope: 'mcp:connect' }),
    } satisfies OAuthClientMetadata,
    state: () => {
      expectedState = randomBytes(24).toString('hex');
      return expectedState;
    },
    clientInformation: () => store[key]?.clientInformation,
    saveClientInformation: async (value) => persist({ ...store[key], clientInformation: value }),
    tokens: () => store[key]?.tokens,
    saveTokens: async (value) => persist({ ...store[key], tokens: value }),
    saveCodeVerifier: async (value) => persist({ ...store[key], codeVerifier: value }),
    codeVerifier: () => {
      const value = store[key]?.codeVerifier;
      if (!value) throw new Error(`MCP OAuth code verifier is missing for ${options.serverName}`);
      return value;
    },
    saveDiscoveryState: async (value) => persist({ ...store[key], discoveryState: value }),
    discoveryState: () => store[key]?.discoveryState,
    invalidateCredentials: async (scope) => {
      const current = { ...store[key] };
      if (scope === 'all' || scope === 'tokens') delete current.tokens;
      if (scope === 'all' || scope === 'client') delete current.clientInformation;
      if (scope === 'all' || scope === 'verifier') delete current.codeVerifier;
      if (scope === 'all' || scope === 'discovery') delete current.discoveryState;
      await persist(current);
    },
    redirectToAuthorization: async (authorizationUrl) => {
      pending = new Promise<string>((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
      });
      const openExternal = options.openExternal || openExternalUrl;
      await openExternal(authorizationUrl);
    },
    waitForAuthorization: async (signal) => {
      if (callbackResult?.error) throw callbackResult.error;
      if (callbackResult?.code) return callbackResult.code;
      if (!pending) {
        pending = new Promise<string>((resolve, reject) => {
          pendingResolve = resolve;
          pendingReject = reject;
        });
      }
      const timeout = setTimeout(() => {
        rejectPending(new Error(`MCP OAuth authorization timed out for ${options.serverName}`));
      }, options.callbackTimeoutMs || DEFAULT_CALLBACK_TIMEOUT_MS);
      timeout.unref?.();
      try {
        if (!signal) return await pending;
        return await Promise.race([
          pending,
          new Promise<string>((_, reject) => {
            if (signal.aborted) reject(signal.reason instanceof Error ? signal.reason : new Error('MCP OAuth cancelled'));
            else signal.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new Error('MCP OAuth cancelled')), { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      rejectPending(new Error('MCP OAuth provider closed'));
      await callback.close();
    },
  };

  return provider;
}

function oauthStoreKey(serverUrl: string): string {
  return createHash('sha256').update(serverUrl).digest('hex').slice(0, 40);
}

async function readOAuthStore(path: string): Promise<StoredOAuthFile> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as StoredOAuthFile : {};
  } catch {
    return {};
  }
}

async function writeOAuthStore(path: string, store: StoredOAuthFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => undefined);
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => undefined);
}

type CallbackServer = {
  url: string;
  onRequest?: (request: IncomingMessage, response: ServerResponse) => void;
  close(): Promise<void>;
};

async function createCallbackServer(serverName: string, timeoutMs = DEFAULT_CALLBACK_TIMEOUT_MS): Promise<CallbackServer> {
  let onRequest: CallbackServer['onRequest'];
  const server: Server = createServer((request, response) => {
    onRequest?.(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeHttpServer(server);
    throw new Error(`Unable to start MCP OAuth callback server for ${serverName}`);
  }
  const timer = setTimeout(() => {
    void closeHttpServer(server);
  }, timeoutMs);
  timer.unref?.();
  return {
    url: `http://127.0.0.1:${address.port}/mcp/oauth/callback`,
    get onRequest() {
      return onRequest;
    },
    set onRequest(value) {
      onRequest = value;
    },
    close: async () => {
      clearTimeout(timer);
      await closeHttpServer(server);
    },
  };
}

function parseCallbackRequest(request: IncomingMessage):
  | { kind: 'ignored' }
  | { kind: 'callback'; code?: string; error?: string; state?: string } {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  if (url.pathname !== '/mcp/oauth/callback') return { kind: 'ignored' };
  return {
    kind: 'callback',
    code: url.searchParams.get('code') || undefined,
    error: url.searchParams.get('error_description') || url.searchParams.get('error') || undefined,
    state: url.searchParams.get('state') || undefined,
  };
}

function callbackHtml(title: string, message: string): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] || char));
  return `<!doctype html><meta charset="utf-8"><title>${escape(title)}</title><main style="font:16px system-ui;max-width:36rem;margin:4rem auto"><h1>${escape(title)}</h1><p>${escape(message)}</p></main>`;
}

export function openExternalUrl(url: URL): void {
  const target = url.toString();
  if (platform() === 'darwin') {
    const child = spawn('open', [target], { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }
  if (platform() === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return;
  }
  const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
  child.unref();
}

async function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
