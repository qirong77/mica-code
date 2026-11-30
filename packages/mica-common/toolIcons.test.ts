import { describe, expect, it } from 'vitest';
import { FALLBACK_TOOL_ICON, MCP_TOOL_ICON, inferToolIcon, toolIcon } from './toolIcons.js';

describe('toolIcon', () => {
  const declared: Record<string, string> = {
    read_file: '📖',
    skill: '✨',
    notes: '🧠',
  };
  const lookup = (name: string) => declared[name];

  it('uses the icon the tool itself declares', () => {
    expect(toolIcon('read_file', lookup)).toBe('📖');
    expect(toolIcon('notes', lookup)).toBe('🧠');
  });

  it('renders every MCP tool with the plug, whatever the server calls it', () => {
    expect(toolIcon('mcp__mica-browser__control_4e54cce9', lookup)).toBe(MCP_TOOL_ICON);
  });

  it('infers a semantic icon when the tool did not declare one', () => {
    // 模型调了一个当前注册表里没有的名字，或插件忘了声明：名字本身已经说明了它在做什么。
    expect(toolIcon('list', lookup)).toBe('📂');
    expect(toolIcon('list_files')).toBe('📂');
    expect(toolIcon('read_file')).toBe('📖');
    expect(toolIcon('write_file')).toBe('✍️');
    expect(toolIcon('ssh_hosts')).toBe('🖥️');
    expect(toolIcon('todo_write')).toBe('📝');
    expect(toolIcon('subagent_inspect')).toBe('🤖');
    expect(toolIcon('ask_user')).toBe('❓');
    expect(toolIcon('wait_for')).toBe('⏳');
    expect(toolIcon('background_tasks_start')).toBe('⚡️');
    expect(toolIcon('background_tasks_read')).toBe('📄');
    expect(toolIcon('background_tasks_kill')).toBe('🛑');
    expect(toolIcon('web_search')).toBe('🔍');
    expect(toolIcon('web_fetch')).toBe('🔗');
    expect(toolIcon('readImage')).toBe('📷');
    expect(toolIcon('list-files')).toBe('📂');
  });

  it('never renders the retired gear, even if a declaration still carries it', () => {
    expect(toolIcon('some_new_tool', lookup)).toBe(FALLBACK_TOOL_ICON);
    expect(toolIcon('some_new_tool', () => '⚙️')).toBe(FALLBACK_TOOL_ICON);
    expect(toolIcon('list', () => '⚙️')).toBe('📂');
    expect(toolIcon('some_new_tool')).not.toBe('⚙️');
    expect(toolIcon(null)).toBe(FALLBACK_TOOL_ICON);
    expect(toolIcon('   ')).toBe(FALLBACK_TOOL_ICON);
    // 声明成空白等于没声明
    expect(toolIcon('blank', () => '  ')).toBe(FALLBACK_TOOL_ICON);
  });

  it('keeps the declared icon ahead of the name-based inference', () => {
    // `grep_search` 的推断是 🔍；工具自己的声明必须赢。
    expect(toolIcon('grep_search')).toBe('🔍');
    expect(toolIcon('grep_search', (name) => (name === 'grep_search' ? '📈' : undefined))).toBe('📈');
  });

  it('exposes the inference on its own for callers that only have a name', () => {
    expect(inferToolIcon('list')).toBe('📂');
    expect(inferToolIcon('mcp__server__anything')).toBe(MCP_TOOL_ICON);
    expect(inferToolIcon('')).toBe(FALLBACK_TOOL_ICON);
  });
});
