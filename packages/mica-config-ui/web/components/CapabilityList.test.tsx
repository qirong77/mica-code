import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CapabilitiesPage } from '../pages/CapabilitiesPage.js';
import { CapabilityList } from './CapabilityList.js';
import { SessionTabs } from './SessionTabs.js';

vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: vi.fn(react.useState) };
});

type Control = {
  children?: React.ReactNode;
  id?: string;
  'data-tab-key'?: string;
  onClick?(): void;
  onChange?(checked: boolean): void;
};

function findControl(node: React.ReactNode, key: string): Control | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement<Control>(child)) continue;
    if (child.props.id === key || child.props['data-tab-key'] === key) return child.props;
    const match = findControl(child.props.children, key);
    if (match) return match;
  }
}

describe('能力分类页签', () => {
  it('默认配置保留四个页签的顺序，默认选中提示词控制', () => {
    const html = renderToStaticMarkup(<CapabilitiesPage />);
    expect(html.match(/role="tablist"/g)).toHaveLength(1);
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    expect(html).toMatch(/aria-selected="true"[^>]*>.*提示词控制.*Tools.*Skills.*MCP servers/s);
  });

  it('点击把对应 key 交给宿主，计数和高亮只随传入值变化', () => {
    const onChange = vi.fn();
    const props = {
      ariaLabel: '能力分类',
      tabs: [
        { key: 'tools', label: 'Tools' },
        { key: 'skills', label: 'Skills' },
      ],
      counts: { tools: '2/4', skills: '0/1' },
      onChange,
    };
    const row = SessionTabs({ ...props, value: 'tools' });
    findControl(row, 'skills')?.onClick?.();
    expect(onChange).toHaveBeenCalledExactlyOnceWith('skills');
    expect(renderToStaticMarkup(row)).toMatch(/aria-selected="true"[^>]*>.*?Tools.*?session-tab-count[^>]*>2\/4</);
    const next = renderToStaticMarkup(<SessionTabs {...props} value="skills" />);
    expect(next).toMatch(/aria-selected="true"[^>]*>.*?Skills.*?session-tab-count[^>]*>0\/1</);
    expect(next.match(/session-tab-active/g)).toHaveLength(1);
  });
});

describe('CapabilityList', () => {
  it('只看关闭项保留组头和完整的组开关，详情按钮不包含开关', () => {
    const group = { key: 'files', label: 'Files' };
    const onToggleGroup = vi.fn();
    vi.mocked(React.useState).mockReturnValueOnce(['tools', vi.fn()]);
    const list = CapabilityList({
      group: 'tools',
      groups: [],
      showTabs: false,
      counts: {},
      countLabel: '1/3 默认启用',
      items: [
        { name: 'read', description: 'Read files', group },
        { name: 'write', description: 'Write files', group },
        { name: 'shell', description: 'Run shell' },
      ],
      isEnabled: (name) => name === 'read',
      onGroupChange: vi.fn(),
      onToggle: vi.fn(),
      onToggleGroup,
      onOpenDetail: vi.fn(),
    });
    const html = renderToStaticMarkup(list);
    expect(html).toContain('只看关闭项 (2)');
    expect(html).not.toContain('Read files');
    expect(html).toContain('Write files');
    expect(html).toContain('id="capability-group-tools-files"');
    expect(html).not.toContain('id="capability-tools-write"');
    expect(html).toMatch(/aria-label="查看 shell 详情"[^>]*>.*?<\/button>.*?id="capability-tools-shell"/s);
    findControl(list, 'capability-group-tools-files')?.onChange?.(true);
    expect(onToggleGroup).toHaveBeenCalledExactlyOnceWith(['read', 'write'], true);
  });

  it('renders single-item groups as normal rows while preserving multi-item groups', () => {
    const html = renderToStaticMarkup(
      <CapabilityList
        groups={[{ key: 'tools', label: 'Tools' }]}
        group="tools"
        onGroupChange={vi.fn()}
        counts={{ tools: '2/4' }}
        items={[
          {
            name: 'agent',
            description: 'Agent description',
            group: { key: 'plugin:subagent', label: 'Subagent' },
          },
          { name: 'read', description: 'Read description', group: { key: 'tasks', label: 'Tasks' } },
          { name: 'write', description: 'Write description', group: { key: 'tasks', label: 'Tasks' } },
          { name: 'standalone', description: 'Standalone description' },
        ]}
        countLabel="2 / 4"
        isEnabled={(name) => name === 'agent' || name === 'read'}
        onToggle={vi.fn()}
        onToggleGroup={vi.fn()}
      />,
    );

    expect(html.match(/role="tab"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="能力分类"');
    expect(html).toContain('class="session-tab-count">2/4');
    expect(html).toContain('id="capability-tools-agent"');
    expect(html).toContain('Agent description');
    expect(html).toContain('插件 Subagent');
    expect(html).not.toContain('capability-group-tools-subagent');
    expect(html).toContain('id="capability-tools-standalone"');
    expect(html).toContain('id="capability-group-tools-tasks"');
    expect(html).toContain('1/2');
    expect(html).not.toContain('id="capability-tools-read"');
    expect(html).not.toContain('id="capability-tools-write"');
  });
});
