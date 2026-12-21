import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const previousMicaHome = process.env.MICA_HOME;
const tempHome = mkdtempSync(join(tmpdir(), 'mica-skills-'));
const mockAgentHome = mkdtempSync(join(tmpdir(), 'mica-agents-home-'));

// 隔离 homedir，使 ~/.agents/skills 与 ~/.config/deveco/skills 落到临时目录，避免污染真实 home。
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return {
    ...actual,
    homedir: () => mockAgentHome,
  };
});

afterAll(() => {
  if (previousMicaHome === undefined) {
    delete process.env.MICA_HOME;
  } else {
    process.env.MICA_HOME = previousMicaHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(mockAgentHome, { recursive: true, force: true });
});

describe('loadSkills', () => {
  it('loads skills from MICA_HOME and normalizes list frontmatter', async () => {
    process.env.MICA_HOME = tempHome;
    const skillDir = join(tempHome, 'skills', 'review-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: review-skill',
        'description: Review code',
        'when_to_use:',
        '  - when reviewing bugs',
        '  - when simplifying code',
        'argument-hint: [path]',
        '---',
        '',
        '# Review instructions',
      ].join('\n'),
      'utf-8',
    );

    vi.resetModules();
    const { getLoadedSkills } = (await import('./loadSkills.js')) as typeof import('./loadSkills.js');
    const skills = getLoadedSkills();

    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: 'review-skill',
      description: 'Review code',
      whenToUse: 'when reviewing bugs; when simplifying code',
      argumentHint: '[path]',
      baseDir: skillDir,
    });
  });

  it('preserves the prompt opt-out when loading a skill from a directory', async () => {
    const { loadSkillFromDir } = await import('./loadSkills.js');
    const dir = join(tempHome, 'manual');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: manual\ndefault-inject: false\n---\n\nUse on demand');
    expect(loadSkillFromDir(dir)).toMatchObject({ name: 'manual', defaultInject: false, content: 'Use on demand' });
  });

  it('loads Multica-injected project skills from .deveco/skills', async () => {
    const previousCwd = process.cwd();
    const projectDir = mkdtempSync(join(tmpdir(), 'mica-project-skills-'));
    const skillDir = join(projectDir, '.deveco', 'skills', 'multica-task');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      ['---', 'name: multica-task', 'description: Follow the task workflow', '---', '', '# Instructions'].join('\n'),
      'utf-8',
    );

    try {
      process.chdir(projectDir);
      const { reloadSkills } = (await import('./loadSkills.js')) as typeof import('./loadSkills.js');
      const skill = reloadSkills().find((item) => item.name === 'multica-task');
      expect(skill).toBeDefined();
      expect(skill?.baseDir).toMatch(/\.deveco\/skills\/multica-task$/);
    } finally {
      process.chdir(previousCwd);
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('loads shared global skills from ~/.agents/skills when MICA_HOME is unset', async () => {
    delete process.env.MICA_HOME;
    const skillDir = join(mockAgentHome, '.agents', 'skills', 'agents-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      ['---', 'name: agents-skill', 'description: Shared global skill', '---', '', '# Instructions'].join('\n'),
      'utf-8',
    );

    try {
      vi.resetModules();
      const { reloadSkills } = (await import('./loadSkills.js')) as typeof import('./loadSkills.js');
      const skill = reloadSkills().find((item) => item.name === 'agents-skill');
      expect(skill).toBeDefined();
      expect(skill?.baseDir).toMatch(/\.agents\/skills\/agents-skill$/);
    } finally {
      rmSync(skillDir, { recursive: true, force: true });
    }
  });

  it('merges runtime-registered skills and lets disk skills win name clashes', async () => {
    process.env.MICA_HOME = tempHome;
    const skillDir = join(tempHome, 'skills', 'clash-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      ['---', 'name: clash-skill', 'description: From disk', '---', '', '# Disk'].join('\n'),
      'utf-8',
    );

    vi.resetModules();
    const { getLoadedSkills, getSkillCatalog, registerRuntimeSkills } =
      (await import('./loadSkills.js')) as typeof import('./loadSkills.js');

    const registration = registerRuntimeSkills('test.plugin', [
      { name: 'builtin-skill', description: 'From plugin', content: '# Plugin', baseDir: '/tmp/builtin-skill' },
      { name: 'clash-skill', description: 'Shadowed', content: '# Shadowed', baseDir: '/tmp/clash' },
    ]);

    expect(registration.skipped).toEqual([
      { name: 'clash-skill', reason: '同名 skill 已存在（磁盘上的 skill 优先）' },
    ]);
    const skills = getLoadedSkills();
    expect(skills.find((skill) => skill.name === 'builtin-skill')?.description).toBe('From plugin');
    expect(skills.find((skill) => skill.name === 'clash-skill')?.description).toBe('From disk');
    expect(getSkillCatalog().find((skill) => skill.name === 'builtin-skill')?.pluginId).toBe('test.plugin');
    expect(getSkillCatalog().find((skill) => skill.name === 'clash-skill')?.pluginId).toBeUndefined();

    registration.dispose();
    expect(getLoadedSkills().some((skill) => skill.name === 'builtin-skill')).toBe(false);
    expect(getSkillCatalog().some((skill) => skill.pluginId === 'test.plugin')).toBe(false);
    rmSync(skillDir, { recursive: true, force: true });
  });
});
