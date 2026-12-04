import { describe, expect, it } from 'vitest';
import { toolIcon, toolLabel } from './tools.js';

describe('tool display vocabulary', () => {
  // 图标由宿主投影（已注册工具自己声明的 emoji）决定；投影里没有时按名字推断。
  const icons: Record<string, string> = { run_shell: '⚡️', read_file: '📖', skill: '✨' };

  it('looks icons up in the host projection', () => {
    expect(toolIcon('run_shell', icons)).toBe('⚡️');
    expect(toolIcon('read_file', icons)).toBe('📖');
  });

  it('infers a semantic icon when the projection has no entry', () => {
    expect(toolIcon('list', icons)).toBe('📂');
    expect(toolIcon('ssh_hosts')).toBe('🖥️');
    expect(toolIcon('unknown_tool', icons)).toBe('🧩');
    expect(toolIcon('unknown_tool')).not.toBe('⚙️');
    expect(toolIcon(null, icons)).toBe('🧩');
  });

  it('labels renamed tools by their current name', () => {
    expect(toolLabel('skill')).toBe('Load skill');
    expect(toolLabel('subagent_drive')).toBe('Drive subagent');
    expect(toolLabel('subagent_inspect')).toBe('Inspect subagent');
    expect(toolLabel('todo_write')).toBe('Plan');
  });

  it('falls back to the raw name for unknown tools', () => {
    expect(toolLabel('some_new_tool')).toBe('some_new_tool');
  });

  it('renders MCP tools with the server prefix', () => {
    expect(toolLabel('mcp__mica-browser__control_4e54cce9')).toBe('[MCP:mica-browser] control');
    expect(toolIcon('mcp__mica-browser__control', icons)).toBe('🔌');
  });
});
