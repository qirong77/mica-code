import { describe, expect, it } from 'vitest';
import { applyCuratorOperations, buildCuratorUserPrompt, CURATOR_SYSTEM_PROMPT, formatConversation, parseCuratorOutput } from './curator.js';
import type { MemoryStoreSnapshot } from './store.js';
import type { MemoryScope } from './scope.js';

const PROFILE: MemoryScope = { kind: 'profile' };
const DIRECTORY: MemoryScope = { kind: 'directory' };

function snapshot(scope: MemoryScope, entries: string[] = []): MemoryStoreSnapshot {
  return {
    scope,
    key: scope.kind,
    title: scope.kind === 'profile' ? '用户偏好' : '常用目录',
    path: `/memory/${scope.kind}.md`,
    label: scope.kind === 'profile' ? 'PROFILE.md' : 'DIRECTORIES.md',
    entries,
    chars: entries.join('\n\n').length,
    budget: 1200,
  };
}

describe('CURATOR_SYSTEM_PROMPT', () => {
  it('only allows broad user background', () => {
    expect(CURATOR_SYSTEM_PROMPT).toContain('用户偏好');
    expect(CURATOR_SYSTEM_PROMPT).toContain('常用工作的绝对目录');
    expect(CURATOR_SYSTEM_PROMPT).toContain('项目的坑');
    expect(CURATOR_SYSTEM_PROMPT).toContain('Agent.md');
    expect(CURATOR_SYSTEM_PROMPT).toContain('三个月后');
    expect(CURATOR_SYSTEM_PROMPT).toContain('不确定就不写');
    expect(CURATOR_SYSTEM_PROMPT).toContain('一律不要保存');
  });

  it('does not present project or domain as valid scopes', () => {
    expect(CURATOR_SYSTEM_PROMPT).toContain('profile|directory');
    expect(CURATOR_SYSTEM_PROMPT).not.toContain('scope":"project');
    expect(CURATOR_SYSTEM_PROMPT).not.toContain('scope":"domain');
  });
});

describe('buildCuratorUserPrompt', () => {
  it('includes only the two background stores and the current directory', () => {
    const prompt = buildCuratorUserPrompt({
      snapshots: [snapshot(PROFILE, ['用户偏好中文']), snapshot(DIRECTORY, ['目录：/repo —— 用途：业务工具'])],
      context: '当前工作目录：/repo',
      messages: [{ role: 'user', content: '以后回答简洁一些' }],
    });

    expect(prompt).toContain('当前工作目录：/repo');
    expect(prompt).toContain('### 用户偏好');
    expect(prompt).toContain('### 常用目录');
    expect(prompt).toContain('以后回答简洁一些');
    expect(prompt).toContain('scope":"directory');
    expect(prompt).toContain('如果对话只包含项目技术细节');
  });
});

describe('parseCuratorOutput', () => {
  it('accepts profile and directory operations', () => {
    const result = parseCuratorOutput(
      JSON.stringify({
        operations: [
          { scope: 'profile', action: 'add', content: '用户偏好中文' },
          { scope: 'directory', action: 'add', content: '目录：/repo —— 用途：业务工具' },
        ],
      }),
    );

    expect(result).toEqual({
      ok: true,
      skipped: 0,
      operations: [
        { scope: 'profile', action: 'add', content: '用户偏好中文' },
        { scope: 'directory', action: 'add', content: '目录：/repo —— 用途：业务工具' },
      ],
    });
  });

  it('rejects project, domain, and legacy operation aliases', () => {
    expect(parseCuratorOutput('{"operations":[{"scope":"project","action":"add","content":"坑"}]}').ok).toBe(false);
    expect(parseCuratorOutput('{"operations":[{"scope":"domain","action":"add","content":"细节"}]}').ok).toBe(false);
    expect(parseCuratorOutput('{"operations":[{"op":"add","path":"/x","value":"偏好"}]}').ok).toBe(false);
  });

  it('supports patch and remove only with an exact old_text', () => {
    const result = parseCuratorOutput(
      '{"operations":[{"scope":"profile","action":"patch","old_text":"中文","content":"中文且简洁"},{"scope":"directory","action":"remove","old_text":"/old"}]}'
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.operations).toHaveLength(2);
      expect(result.operations[0]).toMatchObject({ action: 'patch', old_text: '中文' });
      expect(result.operations[1]).toMatchObject({ action: 'remove', old_text: '/old' });
    }
  });

  it('caps valid operations', () => {
    const result = parseCuratorOutput(JSON.stringify({
      operations: Array.from({ length: 12 }, (_, index) => ({ scope: 'profile', action: 'add', content: `偏好 ${index}` })),
    }));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.operations).toHaveLength(10);
      expect(result.skipped).toBe(2);
    }
  });
});

describe('formatConversation', () => {
  it('redacts secrets before the curator sees the transcript', () => {
    const formatted = formatConversation([
      { role: 'user', content: 'apiKey: nb_S5eMpvM65LuuXvemy6rQIxAy0zMQUav0g09xJ1ar2TA' },
      { role: 'assistant', content: 'Bearer abcdefghijklmnopqrstuvwxyz123456' },
    ]);

    expect(formatted).not.toContain('nb_S5eMpvM65LuuXvemy6rQIxAy0zMQUav0g09xJ1ar2TA');
    expect(formatted).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  });
});

describe('applyCuratorOperations', () => {
  it('writes the allowed profile and directory batches', () => {
    const calls: { scope: MemoryScope; operations: unknown[] }[] = [];
    const result = applyCuratorOperations(
      {
        apply: (scope, operations) => {
          calls.push({ scope, operations });
          return { ok: true, store: snapshot(scope), applied: ['ok'] };
        },
      },
      (operation) => ({ ok: true as const, scope: operation.scope === 'profile' ? PROFILE : DIRECTORY }),
      [
        { scope: 'profile', action: 'add', content: '用户偏好中文' },
        { scope: 'directory', action: 'add', content: '目录：/repo —— 用途：业务工具' },
      ],
    );

    expect(result).toEqual({ applied: 2, failures: [] });
    expect(calls.map((call) => call.scope.kind)).toEqual(['profile', 'directory']);
  });
});
