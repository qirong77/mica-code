import { describe, expect, it } from 'vitest';
import { DEFAULT_THRESHOLD_TOKENS, reachesThreshold, readAutoCompactSettings } from './autoCompact.js';

describe('发送前自动快速压缩', () => {
  it('默认阈值是 128K，且不受模型窗口大小影响', () => {
    expect(readAutoCompactSettings({ modelCompactThreshold: '100000' })).toEqual({
      enabled: true,
      thresholdTokens: 128_000,
    });
    expect(reachesThreshold(128_000, DEFAULT_THRESHOLD_TOKENS)).toBe(true);
    expect(reachesThreshold(200_000, DEFAULT_THRESHOLD_TOKENS)).toBe(true);
  });

  it('低于阈值不触发', () => {
    expect(reachesThreshold(127_999, DEFAULT_THRESHOLD_TOKENS)).toBe(false);
  });

  it('支持关闭开关和修改绝对 token 阈值', () => {
    expect(readAutoCompactSettings({ autoCompact: 'false', thresholdTokens: '200000' })).toMatchObject({
      enabled: false,
      thresholdTokens: 200_000,
    });
    expect(reachesThreshold(199_999, 200_000)).toBe(false);
  });
});
