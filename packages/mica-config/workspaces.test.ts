import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WorkspaceInputError,
  WorkspacesFileError,
  normalizeWorkspaceInput,
  readWorkspaces,
  saveWorkspace,
  workspaceForCwd,
  workspacePrimaryPath,
  workspacesFilePath,
  writeWorkspaces,
} from './workspaces.js';

let home = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-workspaces-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('workspaces store', () => {
  it('returns an empty list when the file does not exist', () => {
    expect(readWorkspaces(home)).toEqual([]);
  });

  it('round-trips a workspace with normalized paths', () => {
    const { workspace } = saveWorkspace(
      { name: '  两个仓库  ', paths: ['/a/one/', '/a/two', '/a/one'], prompt: '  看两个仓库  ' },
      home,
    );
    expect(workspace.name).toBe('两个仓库');
    expect(workspace.paths).toEqual(['/a/one', '/a/two']);
    expect(workspace.prompt).toBe('看两个仓库');
    // 默认不读 AGENT.md
    expect(workspace.readProjectInstructions).toBe(false);
    expect(readWorkspaces(home)).toEqual([workspace]);
    const document = JSON.parse(readFileSync(workspacesFilePath(home), 'utf-8'));
    expect(document.version).toBe(1);
  });

  it('keeps the id and creation time when updating', () => {
    const { workspace } = saveWorkspace({ name: 'A', paths: ['/a'] }, home);
    const { workspace: updated } = saveWorkspace(
      { id: workspace.id, name: 'B', paths: ['/a', '/b'], readProjectInstructions: true },
      home,
    );
    expect(updated.id).toBe(workspace.id);
    expect(updated.createdAt).toBe(workspace.createdAt);
    expect(updated.name).toBe('B');
    expect(updated.readProjectInstructions).toBe(true);
    expect(readWorkspaces(home)).toHaveLength(1);
  });

  it('rejects a second workspace on the same primary directory', () => {
    saveWorkspace({ name: 'A', paths: ['/a'] }, home);
    expect(() => saveWorkspace({ name: 'B', paths: ['/a/'] }, home)).toThrow(WorkspaceInputError);
    // 别的目录相同没关系，只有主目录决定绑定
    expect(() => saveWorkspace({ name: 'B', paths: ['/b', '/a'] }, home)).not.toThrow();
  });

  it('validates input', () => {
    expect(() => saveWorkspace({ name: '', paths: ['/a'] }, home)).toThrow('名字');
    expect(() => saveWorkspace({ name: 'A', paths: [] }, home)).toThrow('至少需要一个目录');
    expect(() => saveWorkspace({ name: 'A', paths: ['relative/dir'] }, home)).toThrow('绝对路径');
    expect(() => saveWorkspace({ name: 'A', paths: ['/a'], prompt: 'x'.repeat(30_000) }, home)).toThrow('默认 prompt');
  });

  it('refuses to overwrite a broken file', () => {
    writeFileSync(workspacesFilePath(home), '{ not json');
    expect(() => readWorkspaces(home)).toThrow(WorkspacesFileError);
    expect(() => saveWorkspace({ name: 'A', paths: ['/a'] }, home)).toThrow(WorkspacesFileError);
    expect(readFileSync(workspacesFilePath(home), 'utf-8')).toBe('{ not json');
  });

  it('drops broken entries but keeps the rest', () => {
    writeFileSync(
      workspacesFilePath(home),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: 'ws_1', name: '好', paths: ['/ok'], prompt: '', readProjectInstructions: false },
          { id: 'ws_2', name: '没有目录', paths: [] },
          'nonsense',
        ],
      }),
    );
    expect(readWorkspaces(home).map((workspace) => workspace.id)).toEqual(['ws_1']);
  });

  it('resolves by cwd', () => {
    const { workspace } = saveWorkspace({ name: 'A', paths: ['/a', '/b'] }, home);
    expect(workspacePrimaryPath(workspace)).toBe('/a');
    expect(workspaceForCwd([workspace], '/a/')?.id).toBe(workspace.id);
    expect(workspaceForCwd([workspace], '/b')).toBeNull();
  });

  it('writes what it was given', () => {
    const workspace = normalizeWorkspaceInput({ name: 'A', paths: ['/a'] }, { now: new Date(0) });
    writeWorkspaces([workspace], home);
    expect(readWorkspaces(home)[0].paths).toEqual(['/a']);
  });

  it('resolves symlinked directories to the same workspace', () => {
    // process.cwd() 拿到的是物理路径（macOS 的 /var → /private/var），用户存下来的常是逻辑路径
    const real = mkdtempSync(join(tmpdir(), 'mica-workspace-real-'));
    const link = join(mkdtempSync(join(tmpdir(), 'mica-workspace-link-')), 'project');
    symlinkSync(real, link);
    try {
      const { workspace } = saveWorkspace({ name: '链接', paths: [link] }, home);
      expect(workspaceForCwd([workspace], real)?.id).toBe(workspace.id);
      // 主目录冲突也按真实路径判定
      expect(() => saveWorkspace({ name: '同一个', paths: [real] }, home)).toThrow('已被工作区');
    } finally {
      rmSync(real, { recursive: true, force: true });
      rmSync(link, { force: true });
    }
  });
});
