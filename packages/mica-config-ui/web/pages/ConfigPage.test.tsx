import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { confirmDialog } from '../components/DialogHost.js';
import { ProviderEditor } from '../components/ProviderEditor.js';
import { ConfigPage } from './ConfigPage.js';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: vi.fn(react.useState) };
});
vi.mock('../useAutoSave.js', () => ({ useAutoSave: () => ({ schedule }) }));
vi.mock('../components/DialogHost.js', () => ({ confirmDialog: vi.fn() }));
vi.mock('../components/ProviderEditor.js', () => ({ ProviderEditor: vi.fn(() => null) }));

const base = { api_base: 'https://example.com', protocol: 'openai_responses' };
const providers = [
  { ...base, id: 'hidden', disabled: true, models: ['first'] },
  { ...base, id: 'active', models: ['second'] },
];

function render(entries: typeof providers) {
  vi.mocked(useState).mockReturnValueOnce([{ providers: entries }, vi.fn()]);
  return renderToStaticMarkup(<ConfigPage />);
}

describe('ConfigPage', () => {
  it('空配置先添加服务商，有配置先显示默认模型，自动选择跳过已隐藏服务商', () => {
    expect(render([])).toMatch(/添加服务商.*新会话默认模型/s);
    expect(render(providers)).toMatch(/新会话默认模型.*自动 · active.*second.*添加服务商/s);
  });

  it('取消不改草稿，确认后才提交删除', async () => {
    vi.mocked(ProviderEditor).mockClear();
    render(providers);
    const { onRemove } = vi.mocked(ProviderEditor).mock.calls[0][0];
    vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await onRemove();
    expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ danger: true }));
    expect(schedule).not.toHaveBeenCalled();
    await onRemove();
    expect(JSON.parse(schedule.mock.calls[0][0]).providers).toEqual([providers[1]]);
  });
});
