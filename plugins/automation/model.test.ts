import { describe, expect, it } from 'vitest';
import {
  addAutomation,
  createAutomation,
  deleteAutomation,
  emptyAutomationData,
  normalizeAutomationData,
  recordAutomationRun,
  updateAutomation,
} from './model.js';

describe('automation model', () => {
  it('keeps the empty store explicit and creates reusable prompts', () => {
    const empty = emptyAutomationData();
    const item = createAutomation({ name: '检查', prompt: '检查当前工作区' }, 10);
    expect(addAutomation(empty, item)).toMatchObject({
      version: 1,
      automations: [{ name: '检查', prompt: '检查当前工作区', runCount: 0 }],
      runs: [],
    });
  });

  it('updates, records and deletes one automation without leaving orphaned runs', () => {
    const item = createAutomation({ name: '检查', prompt: '检查当前工作区' }, 10);
    const created = addAutomation(emptyAutomationData(), item);
    const renamed = updateAutomation(created, item.id, { name: '复查' }, 20);
    const ran = recordAutomationRun(renamed, item.id, 'sent', '已发送', 30);
    expect(ran.automations[0]).toMatchObject({ name: '复查', lastRunAt: 30, runCount: 1 });
    expect(ran.runs[0]).toMatchObject({ automationId: item.id, status: 'sent' });
    expect(deleteAutomation(ran, item.id)).toEqual({ version: 1, automations: [], runs: [] });
  });

  it('rejects an unsupported persisted shape instead of silently resetting it', () => {
    expect(() => normalizeAutomationData({ version: 0, automations: [], runs: [] })).toThrow('版本不受支持');
    expect(() => normalizeAutomationData({ version: 1, automations: 'bad', runs: [] })).toThrow('结构损坏');
  });
});
