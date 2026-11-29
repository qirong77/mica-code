import { describe, expect, it } from 'vitest';
import { formatElapsed } from './format.js';

describe('formatElapsed', () => {
  it('keeps existing behavior', () => {
    expect(formatElapsed(900)).toBe('900ms');
    expect(formatElapsed(1500)).toBe('1.5s');
    expect(formatElapsed(90_000)).toBe('1m 30s');
  });
});
