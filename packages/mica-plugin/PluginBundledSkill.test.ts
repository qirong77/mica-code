import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBundledSkill } from './PluginBundledSkill.js';
import type { PluginContext } from './PluginContext.js';
import type { Skill } from '@packages/mica-skills/types.js';

/**
 * 随包 skill：正文内嵌（单二进制没有插件目录）、装配时落盘到 `$MICA_HOME/<dir>`、再注册。
 * 落盘这一步不是多余的：`/` 补全插入的就是 `baseDir/SKILL.md`，文件不在就列不出来。
 */

const MARKDOWN = [
  '---',
  'name: demo-skill',
  'description: 演示用的随包 skill',
  'when_to_use: Use when the demo runs.',
  'argument-hint: [目标]',
  '---',
  '',
  '# demo',
  '',
  '正文',
].join('\n');

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeContext(home: string) {
  const skills: Skill[] = [];
  const ctx = {
    pluginId: 'demo',
    paths: { config: home },
    skills: {
      register: (skill: Skill) => {
        skills.push(skill);
        return { dispose: vi.fn(), skipped: [] };
      },
    },
  } as unknown as PluginContext;
  return { ctx, skills };
}

describe('registerBundledSkill', () => {
  it('writes the body under $MICA_HOME and registers the parsed skill', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-bundled-skill-'));
    homes.push(home);
    const { ctx, skills } = fakeContext(home);

    const result = registerBundledSkill(ctx, { dirName: 'demo', markdown: MARKDOWN });

    expect(result.dir).toBe(join(home, 'demo'));
    expect(readFileSync(join(result.dir, 'SKILL.md'), 'utf8')).toBe(MARKDOWN);
    expect(skills).toEqual([
      {
        name: 'demo-skill',
        description: '演示用的随包 skill',
        whenToUse: 'Use when the demo runs.',
        argumentHint: '[目标]',
        // 注册的正文去掉 frontmatter：`skill` 工具返回的就是这一段。
        content: '# demo\n\n正文',
        baseDir: result.dir,
      },
    ]);
  });

  it('falls back to the directory name when the frontmatter has no name', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-bundled-skill-'));
    homes.push(home);
    const { ctx, skills } = fakeContext(home);

    registerBundledSkill(ctx, { dirName: 'demo', markdown: '# 没有 frontmatter' });

    expect(skills[0]).toMatchObject({ name: 'demo', description: 'demo' });
  });

  it('leaves an identical file untouched and rewrites a stale one', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-bundled-skill-'));
    homes.push(home);
    const { ctx } = fakeContext(home);

    const first = registerBundledSkill(ctx, { dirName: 'demo', markdown: MARKDOWN });
    const target = join(first.dir, 'SKILL.md');
    const before = statSync(target).mtimeMs;

    // 内容没变就不动文件：模型的 `/` 补全指向它，每次启动都换 mtime 没有意义。
    registerBundledSkill(ctx, { dirName: 'demo', markdown: MARKDOWN });
    expect(statSync(target).mtimeMs).toBe(before);

    // 旧版本残留（或用户手改过）会被写回内嵌的那一份。
    writeFileSync(target, 'stale', 'utf8');
    registerBundledSkill(ctx, { dirName: 'demo', markdown: MARKDOWN });
    expect(readFileSync(target, 'utf8')).toBe(MARKDOWN);
  });
});
