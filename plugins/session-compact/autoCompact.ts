/** 自动压缩默认只在下一轮发送前清理工具结果，不调用模型。 */
export const DEFAULT_THRESHOLD_TOKENS = 128_000;

export type AutoCompactSettings = {
  enabled: boolean;
  /** 发送前的历史上下文达到它，就尝试清理工具结果。 */
  thresholdTokens: number;
};

export function readAutoCompactSettings(values: Record<string, string>): AutoCompactSettings {
  const number = (key: string, fallback: number, min: number): number => {
    const parsed = Number(values[key]);
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
  };
  return {
    enabled: values.autoCompact !== 'false',
    thresholdTokens: number('thresholdTokens', DEFAULT_THRESHOLD_TOKENS, 10_000),
  };
}

export function reachesThreshold(contextTokens: number, thresholdTokens: number): boolean {
  return Number.isFinite(contextTokens) && contextTokens >= thresholdTokens;
}
