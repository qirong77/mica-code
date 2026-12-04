import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveWorkspace } from '@packages/mica-config/workspaces.js';
import { readWorkspaceForCwd, workspacePromptOptions } from './workspace.js';

let home = '';
let repo = '';
let other = '';
const originalHome = process.env.MICA_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-cli-workspace-home-'));
  repo = mkdtempSync(join(tmpdir(), 'mica-cli-workspace-a-'));
  other = mkdtempSync(join(tmpdir(), 'mica-cli-workspace-b-'));
  process.env.MICA_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = originalHome;
  for (const dir of [home, repo, other]) rmSync(dir, { recursive: true, force: true });
});

describe('workspacePromptOptions', () => {
  it('returns nothing outside a workspace', () => {
    expect(workspacePromptOptions(repo)).toBeUndefined();
  });

  it('lists every path and skips AGENT.md by default', () => {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'AGENT.md'), 'old project rules');
    saveWorkspace({ name: '双仓库', paths: [repo, other], prompt: '先看两个仓库' }, home);

    expect(workspacePromptOptions(repo)?.workspace).toEqual({ name: '双仓库', paths: [repo, other] });
    // 默认不读 AGENT.md：目录里有也不进提示词
    expect(workspacePromptOptions(repo)?.projectInstructions).toBeNull();
    expect(readWorkspaceForCwd(repo)?.name).toBe('双仓库');
    // 只有主目录绑定工作区
    expect(workspacePromptOptions(other)).toBeUndefined();
  });

  it('reads AGENT.md from every directory when the workspace opts in', () => {
    writeFileSync(join(repo, 'AGENT.md'), 'repo rules');
    writeFileSync(join(other, 'AGENT.md'), 'other rules');
    saveWorkspace({ name: '双仓库', paths: [repo, other], readProjectInstructions: true }, home);
    const instructions = workspacePromptOptions(repo)?.projectInstructions ?? '';
    expect(instructions).toContain('repo rules');
    expect(instructions).toContain('other rules');
    expect(instructions).toContain('dir=');
  });

  it('falls back to normal behaviour when the file is broken', () => {
    writeFileSync(join(home, 'workspaces.json'), '{ broken');
    expect(readWorkspaceForCwd(repo)).toBeNull();
    expect(workspacePromptOptions(repo)).toBeUndefined();
  });
});
