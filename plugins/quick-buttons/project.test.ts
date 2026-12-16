import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EMPTY_PROJECT_QUICK_BUTTONS,
  composeSelectorLabel,
  parseFrontmatter,
  parseSelectionKey,
  readProjectQuickButtons,
  resolvedSelections,
  selectionActionKey,
  type ProjectQuickButtons,
} from './project.js';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quick-buttons-project-'));
  dirs.push(dir);
  return dir;
}

function writeConfig(dir: string, value: unknown) {
  mkdirSync(join(dir, '.mica'), { recursive: true });
  writeFileSync(
    join(dir, '.mica', 'quick-buttons.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
    'utf8',
  );
}

function writeSpace(dir: string, slug: string, frontmatter: string, at?: number) {
  const space = join(dir, 'spaces', slug);
  mkdirSync(space, { recursive: true });
  const file = join(space, 'space.md');
  writeFileSync(file, `---\n${frontmatter}\n---\n\n## 当前进展\n`, 'utf8');
  if (at) utimesSync(file, at, at);
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('readProjectQuickButtons', () => {
  it('returns empty when cwd is missing or the config does not exist / is malformed', () => {
    expect(readProjectQuickButtons(undefined)).toEqual(EMPTY_PROJECT_QUICK_BUTTONS);
    expect(readProjectQuickButtons('')).toEqual(EMPTY_PROJECT_QUICK_BUTTONS);
    const dir = makeDir();
    expect(readProjectQuickButtons(dir)).toEqual(EMPTY_PROJECT_QUICK_BUTTONS);
    writeConfig(dir, '{not json');
    expect(readProjectQuickButtons(dir)).toEqual(EMPTY_PROJECT_QUICK_BUTTONS);
    writeConfig(dir, { buttons: 'nope', selectors: 'nope' });
    expect(readProjectQuickButtons(dir)).toEqual(EMPTY_PROJECT_QUICK_BUTTONS);
  });

  it('reads static buttons and drops invalid or duplicate entries', () => {
    const dir = makeDir();
    writeConfig(dir, {
      version: 1,
      buttons: [
        { id: 'board', label: '看板', url: 'http://127.0.0.1:5288/', description: 'Space 看板' },
        { label: '没地址' },
        { id: 'bad url', label: '坏地址', url: 'javascript:alert(1)' },
        { id: 'board', label: '重复', url: 'https://example.com/dup' },
        { label: '日志', url: 'https://example.com/log' },
      ],
    });
    const project = readProjectQuickButtons(dir);
    expect(project.buttons).toEqual([
      { id: 'board', label: '看板', url: 'http://127.0.0.1:5288/', description: 'Space 看板' },
      { id: 'button-1', label: '日志', url: 'https://example.com/log' },
    ]);
    expect(project.selectors).toEqual([]);
  });

  it('reads inline selector options', () => {
    const dir = makeDir();
    writeConfig(dir, {
      selectors: [
        {
          id: 'env',
          label: '环境',
          icon: 'globe',
          options: [
            { value: 'osim108', label: 'osim108', detail: '测试' },
            { value: 'osim108', label: '重复' },
            { value: '', label: '空值' },
            { value: 'pre', label: 'pre' },
          ],
        },
        { id: 'Bad Id', label: '坏 id', options: [{ value: 'x', label: 'x' }] },
      ],
    });
    const project = readProjectQuickButtons(dir);
    expect(project.selectors).toEqual([
      {
        id: 'env',
        label: '环境',
        icon: 'globe',
        options: [
          { value: 'osim108', label: 'osim108', detail: '测试' },
          { value: 'pre', label: 'pre' },
        ],
      },
    ]);
  });

  it('resolves a source selector from subdirectory frontmatter, most recent first', () => {
    const dir = makeDir();
    const old = new Date('2026-12-01T00:00:00Z');
    const recent = new Date('2026-12-15T00:00:00Z');
    writeSpace(
      dir,
      'demand-a',
      'title: 需求 A\nslug: demand-a\nstatus: doing\ncreated: 2026-12-01',
      old.getTime() / 1000,
    );
    writeSpace(
      dir,
      'demand-b',
      'title: 需求 B\nslug: demand-b\nstatus: 待验收\ncreated: 2026-12-15',
      recent.getTime() / 1000,
    );
    // 隐藏目录、下划线目录、没有 space.md 的目录都不进选项
    writeSpace(dir, '_archive', 'title: 归档\nslug: _archive\n');
    mkdirSync(join(dir, 'spaces', 'no-entry'), { recursive: true });
    writeConfig(dir, {
      selectors: [
        {
          id: 'demand',
          label: '需求',
          source: { dir: 'spaces', entry: 'space.md', value: 'slug', label: 'title', detail: 'status' },
        },
      ],
    });
    const project = readProjectQuickButtons(dir);
    expect(project.selectors).toHaveLength(1);
    expect(project.selectors[0]?.options).toEqual([
      { value: 'demand-b', label: '需求 B', detail: '待验收' },
      { value: 'demand-a', label: '需求 A', detail: 'doing' },
    ]);
  });

  it('refuses source directories that escape cwd or non-file entries', () => {
    const dir = makeDir();
    writeConfig(dir, {
      selectors: [
        { id: 'escape', label: '逃逸', source: { dir: '../elsewhere', entry: 'space.md' } },
        { id: 'entry', label: '路径', source: { dir: 'spaces', entry: '../space.md' } },
        { id: 'abs', label: '绝对', source: { dir: '/etc', entry: 'space.md' } },
      ],
    });
    const project = readProjectQuickButtons(dir);
    expect(project.selectors.map((selector) => selector.options)).toEqual([[], [], []]);
  });
});

describe('selector helpers', () => {
  it('parses frontmatter scalars, quotes and inline arrays', () => {
    const data = parseFrontmatter(
      '---\ntitle: "带引号的需求"\nslug: demand-a\nrepos: [a, "b"]\nstatus: doing\n---\nbody',
    );
    expect(data).toMatchObject({
      title: '带引号的需求',
      slug: 'demand-a',
      repos: 'a、b',
      status: 'doing',
    });
    expect(parseFrontmatter('没有 frontmatter')).toEqual({});
  });

  it('composes a pill label no longer than the host allows', () => {
    const selector = { id: 'demand', label: '需求', options: [] };
    expect(composeSelectorLabel(selector, '')).toBe('需求：未选');
    expect(composeSelectorLabel(selector, '短标题')).toBe('需求：短标题');
    const long = composeSelectorLabel(selector, '很长'.repeat(20));
    expect(long.length).toBe(24);
    expect(long.endsWith('…')).toBe(true);
  });

  it('round-trips the menu key and only keeps selections whose option still exists', () => {
    const key = selectionActionKey('demand', '2026-12-11:qiwei');
    expect(key).toBe('demand:2026-12-11:qiwei');
    expect(parseSelectionKey(key)).toEqual({ selectorId: 'demand', value: '2026-12-11:qiwei' });
    expect(parseSelectionKey('no-colon')).toBeNull();

    const project: ProjectQuickButtons = {
      buttons: [],
      selectors: [
        {
          id: 'demand',
          label: '需求',
          options: [
            { value: 'a', label: '需求 A', detail: 'doing' },
            { value: 'b', label: '需求 B' },
          ],
        },
      ],
    };
    expect(resolvedSelections(project, { demand: 'a' })).toEqual([
      { selector: project.selectors[0], option: { value: 'a', label: '需求 A', detail: 'doing' } },
    ]);
    expect(resolvedSelections(project, { demand: 'removed' })).toEqual([]);
    expect(resolvedSelections(project, {})).toEqual([]);
  });
});
