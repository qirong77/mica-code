import { describe, expect, it } from 'vitest';
import { pairsToRecord, recordKey, recordPairs, rowIssue } from './keyValueDraft.js';

const isHeaderName = (name: string) => /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name.trim());

describe('key value rows', () => {
  it('round trips a record through the row list', () => {
    const record = { 'x-opencode-session': 'abc', 'x-trace': '1' };
    expect(recordPairs(record)).toEqual([
      { key: 'x-opencode-session', value: 'abc' },
      { key: 'x-trace', value: '1' },
    ]);
    expect(pairsToRecord(recordPairs(record))).toEqual(record);
    expect(recordKey(record)).toBe(recordKey(recordPairs(record) && { 'x-opencode-session': 'abc', 'x-trace': '1' }));
  });

  it('keeps empty values but drops rows without a name', () => {
    expect(pairsToRecord([{ key: 'x-flag', value: '' }, { key: '  ', value: 'ignored' }])).toEqual({ 'x-flag': '' });
    expect(pairsToRecord([{ key: ' ', value: 'x' }])).toBeNull();
    expect(pairsToRecord([])).toBeNull();
  });

  it('treats the last of two same-name rows as the winner', () => {
    expect(pairsToRecord([{ key: 'x-a', value: '1' }, { key: 'x-a', value: '2' }])).toEqual({ 'x-a': '2' });
  });

  it('points at the row that is wrong instead of the whole list', () => {
    expect(rowIssue([{ key: 'x-a', value: '1' }], isHeaderName)).toBeNull();
    expect(rowIssue([{ key: 'good', value: '1' }, { key: 'bad name', value: '1' }], isHeaderName)).toEqual({
      index: 1,
      message: '这一行的名字不合法：bad name',
    });
    // 头名不区分大小写：X-Trace 与 x-trace 是同一个头。
    expect(rowIssue([{ key: 'X-Trace', value: '1' }, { key: 'x-trace', value: '2' }], isHeaderName)).toEqual({
      index: 1,
      message: '与前面的 x-trace 重名（头名不区分大小写）',
    });
    expect(rowIssue([{ key: '  ', value: 'ignored' }], isHeaderName)).toBeNull();
  });

  it('ignores a non-record value instead of inventing rows', () => {
    expect(recordPairs(undefined)).toEqual([]);
    expect(recordPairs(['a'])).toEqual([]);
    expect(recordKey(undefined)).toBe('[]');
  });
});
