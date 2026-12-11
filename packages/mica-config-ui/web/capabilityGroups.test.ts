import { describe, expect, it } from 'vitest';
import {
  applyGroupEnabled,
  buildCapabilitySections,
  capabilityToggleNames,
  nextGroupEnabled,
} from './capabilityGroups.js';

const tools = [
  { name: 'apply_patch', group: { key: 'edit', label: '文件修改' } },
  { name: 'session_peers', group: { key: 'session', label: '会话自治' } },
  { name: 'session_inspect', group: { key: 'session', label: '会话自治' } },
  { name: 'skill' },
];

describe('buildCapabilitySections', () => {
  it('splits by first appearance and keeps ungrouped items separate', () => {
    const sections = buildCapabilitySections(tools, () => true);
    expect(sections.map((section) => section.key)).toEqual(['edit', 'session', null]);
    expect(sections[1]?.items.map((item) => item.name)).toEqual(['session_peers', 'session_inspect']);
    expect(sections[2]?.label).toBeNull();
  });

  it('reports all / none / partial from the enabled set', () => {
    const disabled = new Set(['session_inspect']);
    const sections = buildCapabilitySections(tools, (name) => !disabled.has(name));
    expect(sections.map((section) => section.state)).toEqual(['all', 'partial', 'all']);
    expect(buildCapabilitySections(tools, () => false).map((section) => section.state)).toEqual([
      'none',
      'none',
      'none',
    ]);
  });

  it('merges a group even when other tools sit between its members', () => {
    const repeated = [
      { name: 'session_fork', group: { key: 'session', label: '会话自治' } },
      { name: 'read_file', group: { key: 'file', label: '文件读取' } },
      { name: 'session_peers', group: { key: 'session', label: '会话自治' } },
    ];
    const sections = buildCapabilitySections(repeated, () => true);
    expect(sections.map((section) => section.key)).toEqual(['session', 'file']);
    expect(sections[0]?.items.map((item) => item.name)).toEqual(['session_fork', 'session_peers']);
  });

  it('keeps ungrouped rows in place instead of collecting them at the end', () => {
    const mixed = [
      { name: 'alpha', group: null },
      { name: 'session_peers', group: { key: 'session', label: '会话自治' } },
      { name: 'session_inspect', group: { key: 'session', label: '会话自治' } },
      { name: 'beta', group: null },
    ];
    const sections = buildCapabilitySections(mixed, () => true);
    expect(sections.map((section) => section.key)).toEqual([null, 'session', null]);
    expect(sections.map((section) => section.items.length)).toEqual([1, 2, 1]);
  });
});

describe('nextGroupEnabled', () => {
  it('turns a fully enabled group off and anything else on', () => {
    expect(nextGroupEnabled('all')).toBe(false);
    expect(nextGroupEnabled('partial')).toBe(true);
    expect(nextGroupEnabled('none')).toBe(true);
  });
});

describe('applyGroupEnabled', () => {
  it('removes every member when enabling and appends missing ones when disabling', () => {
    expect(
      applyGroupEnabled(
        ['session_peers', 'run_shell'],
        ['session_peers', 'session_inspect'],
        true,
      ),
    ).toEqual(['run_shell']);
    expect(
      applyGroupEnabled(['run_shell'], ['session_peers', 'session_inspect'], false),
    ).toEqual([
      'run_shell',
      'session_peers',
      'session_inspect',
    ]);
  });

  it('does not duplicate names already disabled', () => {
    expect(applyGroupEnabled(['session_inspect'], ['session_inspect'], false)).toEqual([
      'session_inspect',
    ]);
  });
});

describe('capabilityToggleNames', () => {
  it('updates every group member from an individual detail entry', () => {
    expect(capabilityToggleNames(tools, 'session_inspect')).toEqual([
      'session_peers',
      'session_inspect',
    ]);
    expect(applyGroupEnabled(['skill'], capabilityToggleNames(tools, 'session_inspect'), false)).toEqual([
      'skill',
      'session_peers',
      'session_inspect',
    ]);
    expect(capabilityToggleNames(tools, 'skill')).toEqual(['skill']);
  });
});
