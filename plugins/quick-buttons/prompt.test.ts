import { describe, expect, it } from 'vitest';
import { renderQuickButtonsPrompt } from './prompt.js';

describe('renderQuickButtonsPrompt', () => {
  it('keeps the link-button policy and adds no selection block when nothing is selected', () => {
    const text = renderQuickButtonsPrompt();
    expect(text).toContain('## 快捷按钮');
    expect(text).toContain('quick_buttons');
    expect(text).not.toContain('## 当前选择');
  });

  it('lists the user-selected items so the agent knows which demand is being worked on', () => {
    const text = renderQuickButtonsPrompt({
      selections: [
        { selector: '需求', label: '企微换车务', value: '2026-12-11-qiwei-replace-staff', detail: 'doing' },
        { selector: '环境', label: '', value: 'osim108' }, // 空标签丢掉
      ],
    });
    expect(text).toContain('## 当前选择');
    expect(text).toContain('- 需求：企微换车务（2026-12-11-qiwei-replace-staff） · doing');
    expect(text).not.toContain('环境');
  });
});
