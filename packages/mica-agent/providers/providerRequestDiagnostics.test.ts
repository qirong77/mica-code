import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const diagnostics = vi.hoisted(() => {
  const scope = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    timed: vi.fn(),
    timedResult: vi.fn(),
  };
  return {
    scope,
    logger: vi.fn(() => scope),
    processIdentity: () => ({ pid: 4242, generation: 'test-generation' }),
  };
});

vi.mock('@packages/mica-diagnostics/index.js', () => ({
  logger: diagnostics.logger,
  processIdentity: diagnostics.processIdentity,
}));

import {
  classifyRequestFailurePhase,
  logProviderRequestFailed,
  logProviderRequestRetry,
  logProviderRetryRecovered,
  providerRequestFailureFields,
  providerRequestHost,
  type RequestAttemptSnapshot,
} from './providerRequestDiagnostics.js';

const context = {
  providerId: 'us-codexgo',
  protocol: 'openai_responses',
  model: 'gpt-test',
  host: '127.0.0.1:20133',
};

function snapshot(patch: Partial<RequestAttemptSnapshot> = {}): RequestAttemptSnapshot {
  return {
    attemptStartedAt: 1_000,
    requestStartedAt: 500,
    headersReceived: false,
    streamedOutput: false,
    transportHooked: true,
    ...patch,
  };
}

beforeEach(() => {
  diagnostics.scope.warn.mockClear();
  diagnostics.scope.info.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('providerRequestHost', () => {
  it('keeps the host and port of the actual endpoint', () => {
    expect(providerRequestHost('https://api.deepseek.com/v1')).toBe('api.deepseek.com');
    expect(providerRequestHost('http://155.254.127.215:20133/v1')).toBe('155.254.127.215:20133');
  });

  it('omits an unparsable or missing base url', () => {
    expect(providerRequestHost(undefined)).toBeUndefined();
    expect(providerRequestHost('not a url')).toBeUndefined();
  });
});

describe('classifyRequestFailurePhase', () => {
  it('marks idle stream watchdogs before transport classification', () => {
    const timeout = Object.assign(new Error('No stream data from provider for 180s'), { name: 'TimeoutError' });
    expect(classifyRequestFailurePhase(timeout, snapshot({ headersReceived: true }))).toBe('idle-timeout');
  });

  it('keeps http status failures separate from resets', () => {
    const failure = Object.assign(new Error('503 busy'), { status: 503 });
    expect(classifyRequestFailurePhase(failure, snapshot({ headersReceived: true }))).toBe('http-error');
  });

  it('distinguishes before-headers, before-first-byte and mid-stream', () => {
    const reset = Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' });
    expect(classifyRequestFailurePhase(reset, snapshot({ transportError: reset }))).toBe('before-headers');
    expect(classifyRequestFailurePhase(reset, snapshot({ headersReceived: true }))).toBe('before-first-byte');
    expect(
      classifyRequestFailurePhase(reset, snapshot({ headersReceived: true, streamedOutput: true })),
    ).toBe('mid-stream');
  });

  it('reports unknown when the protocol bypasses the injected fetch and nothing was streamed', () => {
    expect(classifyRequestFailurePhase(new Error('boom'), snapshot({ transportHooked: false }))).toBe('unknown');
  });
});

describe('providerRequestFailureFields', () => {
  it('carries transport code/status and bounds the error text', () => {
    const transportError = Object.assign(new Error('The socket connection was closed unexpectedly'), {
      code: 'ECONNRESET',
      name: 'Error',
    });
    const fields = providerRequestFailureFields(new Error('x'.repeat(500)), snapshot({ transportError }));
    expect(fields).toMatchObject({
      phase: 'before-headers',
      name: 'Error',
      code: 'ECONNRESET',
      error: 'x'.repeat(300),
    });
  });
});

describe('provider request diagnostics events', () => {
  it('writes one request-retry line with routing, attempt timing and failure phase', () => {
    vi.spyOn(Date, 'now').mockReturnValue(3_000);
    const error = Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' });
    logProviderRequestRetry(context, {
      attempt: 3,
      maxRetries: 10,
      delayMs: 8_000,
      error,
      snapshot: snapshot({ transportError: error }),
    });
    expect(diagnostics.scope.warn).toHaveBeenCalledWith('request-retry', {
      pid: 4242,
      generation: 'test-generation',
      ...context,
      attempt: 3,
      maxRetries: 10,
      delayMs: 8_000,
      attemptMs: 2_000,
      requestMs: 2_500,
      phase: 'before-headers',
      name: 'Error',
      code: 'ECONNRESET',
      error: 'The socket connection was closed unexpectedly',
    });
  });

  it('writes recovery and final-failure lines', () => {
    logProviderRetryRecovered(context, { retries: 2, durationMs: 12_345 });
    expect(diagnostics.scope.info).toHaveBeenCalledWith('request-retry-recovered', {
      pid: 4242,
      generation: 'test-generation',
      ...context,
      retries: 2,
      durationMs: 12_345,
    });

    const error = Object.assign(new Error('400 bad request'), { status: 400 });
    logProviderRequestFailed(context, {
      error,
      retries: 0,
      durationMs: 40,
      snapshot: snapshot({ headersReceived: true }),
    });
    expect(diagnostics.scope.warn).toHaveBeenCalledWith('request-failed', expect.objectContaining({
      providerId: 'us-codexgo',
      retries: 0,
      durationMs: 40,
      phase: 'http-error',
      status: 400,
      error: '400 bad request',
    }));
  });
});
