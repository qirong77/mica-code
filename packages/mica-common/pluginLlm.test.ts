import { describe, expect, it } from 'vitest';
import { resolveUseDefaultModel } from './pluginLlm.js';

describe('resolveUseDefaultModel', () => {
  it('没拨开关就跟随默认模型', () => {
    expect(resolveUseDefaultModel({})).toBe(true);
    expect(resolveUseDefaultModel({ useDefaultModel: '' })).toBe(true);
    // 选过服务商也不改变默认：要不要用它，只看开关。
    expect(resolveUseDefaultModel({ provider: 'openai', model: 'gpt-5' })).toBe(true);
  });

  it('只有明确关掉才用插件自己选的服务商与模型', () => {
    expect(resolveUseDefaultModel({ useDefaultModel: 'true' })).toBe(true);
    expect(resolveUseDefaultModel({ useDefaultModel: 'false' })).toBe(false);
    expect(resolveUseDefaultModel({ useDefaultModel: 'false', provider: 'openai' })).toBe(false);
  });
});
