import { describe, expect, it } from 'vitest';
import { isCertificateVerificationError } from './wireObfuscation.js';

describe('Session Service TLS error classification', () => {
  it('recognizes certificate failures through wrapped causes', () => {
    expect(
      isCertificateVerificationError(
        new Error('fetch failed', {
          cause: new Error('unknown certificate verification error'),
        }),
      ),
    ).toBe(true);
    expect(isCertificateVerificationError(new Error('socket reset'))).toBe(false);
  });
});
