import { describe, expect, it } from 'vitest';
import {
  findGitComparePin,
  gitComparePinId,
  gitComparePinSubtitle,
  gitComparePinTitle,
  gitComparePinsDocument,
  MAX_GIT_COMPARE_PINS,
  normalizeGitComparePin,
  readGitComparePins,
  removeGitComparePin,
  upsertGitComparePin,
  type GitComparePin,
} from './gitComparePins.js';

const base = {
  repository: '/Users/me/mis',
  head: '2026_1211_bill_action_overflow',
  base: 'master',
  label: '账单列表操作列按钮被裁断',
  source: 'job:2026-12-11-bill-action-overflow',
  createdAt: 1000,
  updatedAt: 1000,
};

describe('normalizeGitComparePin', () => {
  it('keeps a complete pin and derives its id', () => {
    const pin = normalizeGitComparePin(base);
    expect(pin).toMatchObject({
      id: gitComparePinId('/Users/me/mis', '2026_1211_bill_action_overflow', 'master'),
      repository: '/Users/me/mis',
      head: '2026_1211_bill_action_overflow',
      base: 'master',
      label: '账单列表操作列按钮被裁断',
      source: 'job:2026-12-11-bill-action-overflow',
      createdAt: 1000,
      updatedAt: 1000,
    });
  });

  it('treats a missing head or base as "worktree" / "auto baseline"', () => {
    const pin = normalizeGitComparePin({ repository: '/repo', base: 'master' });
    expect(pin?.head).toBeNull();
    expect(pin?.base).toBe('master');
    expect(normalizeGitComparePin({ repository: '/repo', head: 'feat' })?.base).toBeNull();
  });

  it('drops entries without a repository', () => {
    expect(normalizeGitComparePin({ head: 'feat' })).toBeNull();
    expect(normalizeGitComparePin({ repository: '   ' })).toBeNull();
    expect(normalizeGitComparePin(null)).toBeNull();
    expect(normalizeGitComparePin('nope')).toBeNull();
  });

  it('defaults the source to user and the label to empty', () => {
    const pin = normalizeGitComparePin({ repository: '/repo' });
    expect(pin?.source).toBe('user');
    expect(pin?.label).toBe('');
  });

  it('ignores a trailing separator so the same repository compares equal', () => {
    expect(gitComparePinId('/repo/', null, null)).toBe(gitComparePinId('/repo', null, null));
  });

  it('keeps createdAt but takes now for updatedAt', () => {
    const pin = normalizeGitComparePin({ repository: '/repo', createdAt: 5 }, { now: 42 });
    expect(pin?.createdAt).toBe(5);
    expect(pin?.updatedAt).toBe(5);
  });
});

describe('upsertGitComparePin', () => {
  it('adds a new pin to the front', () => {
    const existing = readGitComparePins({ pins: [base] });
    const { pins, pin } = upsertGitComparePin(existing, { repository: '/repo', head: 'feat' }, { now: 2000 });
    expect(pins[0]).toBe(pin);
    expect(pins).toHaveLength(2);
    expect(pin?.updatedAt).toBe(2000);
  });

  it('refreshes the timestamp of the same comparison instead of duplicating it', () => {
    const existing = readGitComparePins({ pins: [base] });
    const { pins, pin } = upsertGitComparePin(existing, base, { now: 3000 });
    expect(pins).toHaveLength(1);
    expect(pin?.createdAt).toBe(1000);
    expect(pin?.updatedAt).toBe(3000);
  });

  it('keeps the previous label when the new one is empty', () => {
    const existing = readGitComparePins({ pins: [base] });
    const { pin } = upsertGitComparePin(existing, { ...base, label: '' }, { now: 3000 });
    expect(pin?.label).toBe('账单列表操作列按钮被裁断');
  });

  it('replaces the label when the caller supplies one', () => {
    const existing = readGitComparePins({ pins: [base] });
    const { pin } = upsertGitComparePin(existing, { ...base, label: '新标题' }, { now: 3000 });
    expect(pin?.label).toBe('新标题');
  });

  it('returns the list untouched for an unusable input', () => {
    const existing = readGitComparePins({ pins: [base] });
    const { pins, pin } = upsertGitComparePin(existing, { head: 'feat' }, { now: 3000 });
    expect(pin).toBeNull();
    expect(pins).toHaveLength(1);
  });

  it('caps the list', () => {
    const many: GitComparePin[] = Array.from(
      { length: MAX_GIT_COMPARE_PINS + 5 },
      (_, index) => normalizeGitComparePin({ repository: `/repo-${index}`, updatedAt: index })!,
    );
    const { pins } = upsertGitComparePin(many, { repository: '/newest' }, { now: 9999 });
    expect(pins).toHaveLength(MAX_GIT_COMPARE_PINS);
    expect(pins[0].repository).toBe('/newest');
  });
});

describe('readGitComparePins', () => {
  it('drops malformed rows and duplicates', () => {
    const pins = readGitComparePins({
      pins: [base, base, { head: 'no-repository' }, null, '/not-an-object'],
    });
    expect(pins).toHaveLength(1);
  });

  it('orders by updatedAt, newest first', () => {
    const pins = readGitComparePins({
      pins: [
        { ...base, repository: '/old', updatedAt: 1 },
        { ...base, repository: '/new', updatedAt: 9 },
      ],
    });
    expect(pins.map((pin) => pin.repository)).toEqual(['/new', '/old']);
  });

  it('survives a document that is not an object', () => {
    expect(readGitComparePins(null)).toEqual([]);
    expect(readGitComparePins('{')).toEqual([]);
    expect(readGitComparePins({ pins: 'nope' })).toEqual([]);
  });
});

describe('removeGitComparePin', () => {
  const pins = readGitComparePins({ pins: [base, { ...base, repository: '/repo-2' }] });

  it('removes by id', () => {
    expect(removeGitComparePin(pins, gitComparePinId('/Users/me/mis', base.head, base.base))).toHaveLength(1);
  });

  it('removes by repository + refs, which is what scripts have at hand', () => {
    const left = removeGitComparePin(pins, { repository: '/repo-2', head: base.head, base: base.base });
    expect(left).toHaveLength(1);
    expect(left[0].repository).toBe('/Users/me/mis');
  });

  it('ignores an unknown target', () => {
    expect(removeGitComparePin(pins, { repository: '/nope' })).toHaveLength(2);
    expect(removeGitComparePin(pins, '')).toHaveLength(2);
  });
});

describe('display helpers', () => {
  it('builds the subtitle from the repository name and both refs', () => {
    expect(gitComparePinSubtitle(normalizeGitComparePin(base))).toBe(
      'mis · 2026_1211_bill_action_overflow 相对 master',
    );
    expect(gitComparePinSubtitle(normalizeGitComparePin({ repository: '/a/b', head: null, base: null }))).toBe(
      'b · 工作区 相对 自动基线',
    );
  });

  it('prefers the caller label as the title', () => {
    expect(gitComparePinTitle(normalizeGitComparePin(base))).toBe('账单列表操作列按钮被裁断');
    expect(gitComparePinTitle(normalizeGitComparePin({ repository: '/a/b' }))).toBe('b · 工作区 相对 自动基线');
  });

  it('finds the pin for the current comparison', () => {
    const pins = readGitComparePins({ pins: [base] });
    expect(findGitComparePin(pins, { repository: '/Users/me/mis', head: base.head, base: 'master' })).not.toBeNull();
    expect(findGitComparePin(pins, { repository: '/Users/me/mis', head: 'other', base: 'master' })).toBeNull();
    expect(findGitComparePin([], { repository: '/Users/me/mis' })).toBeNull();
  });
});

describe('gitComparePinsDocument', () => {
  it('writes the version and the ordered pins', () => {
    const document = gitComparePinsDocument(readGitComparePins({ pins: [base] }));
    expect(document.version).toBe(1);
    expect(document.pins).toHaveLength(1);
  });
});
