import { describe, expect, it } from 'vitest';
import { parseCliArgs } from './args.js';

describe('parseCliArgs', () => {
  it('keeps the no-argument invocation interactive', () => {
    expect(parseCliArgs([])).toEqual({ mode: 'interactive' });
  });

  it('parses interactive session resume flags', () => {
    expect(parseCliArgs(['--resume', 'session-1'])).toEqual({ mode: 'interactive', sessionId: 'session-1' });
    expect(parseCliArgs(['--resume=session-2'])).toEqual({ mode: 'interactive', sessionId: 'session-2' });
    expect(parseCliArgs(['--resume'])).toMatchObject({ mode: 'error' });
  });

  it('parses codex-style exec invocations', () => {
    expect(
      parseCliArgs([
        'exec',
        '--json',
        '--dangerously-skip-permissions',
        '--dir',
        '/work/task',
        '--model',
        'openai/gpt-5',
        '--variant',
        'high',
        '--role',
        'reviewer',
        '--session',
        'session-1',
        'fix tests',
      ]),
    ).toEqual({
      mode: 'exec',
      json: true,
      prompt: 'fix tests',
      sessionId: 'session-1',
      cwd: '/work/task',
      model: 'openai/gpt-5',
      variant: 'high',
      role: 'reviewer',
      maxTurns: undefined,
      thinking: false,
      noSave: false,
      dangerouslySkipPermissions: true,
      mcpConfigPath: undefined,
      strictMcpConfig: false,
      mcpInitTimeoutMs: undefined,
      title: undefined,
      thread: undefined,
      tags: [],
    });
  });

  it('parses equals-form flags and managed MCP options', () => {
    expect(
      parseCliArgs([
        'exec',
        '--session=abc',
        '--max-turns=3',
        '--mcp-config=/tmp/mcp.json',
        '--strict-mcp-config',
        '--mcp-init-timeout-ms=3000',
        '--thinking',
        'continue',
      ]),
    ).toMatchObject({
      mode: 'exec',
      json: false,
      sessionId: 'abc',
      maxTurns: 3,
      mcpConfigPath: '/tmp/mcp.json',
      strictMcpConfig: true,
      mcpInitTimeoutMs: 3000,
      thinking: true,
      prompt: 'continue',
    });
  });

  it('supports version and model-discovery probes without entering the UI', () => {
    expect(parseCliArgs(['--version'])).toEqual({ mode: 'version' });
    expect(parseCliArgs(['models'])).toEqual({ mode: 'models', verbose: false, json: false });
    expect(parseCliArgs(['models', '--verbose'])).toEqual({
      mode: 'models',
      verbose: true,
      json: false,
    });
    expect(parseCliArgs(['models', '--json'])).toEqual({
      mode: 'models',
      verbose: false,
      json: true,
    });
    expect(parseCliArgs(['models', '--verbose', '--json'])).toEqual({
      mode: 'models',
      verbose: true,
      json: true,
    });
    expect(parseCliArgs(['peers'])).toEqual({ mode: 'peers', json: false });
    expect(parseCliArgs(['peers', '--json'])).toEqual({ mode: 'peers', json: true });
    expect(parseCliArgs(['peers', '--nope'])).toMatchObject({ mode: 'error' });
  });

  it('parses the --no-save flag for one-shot background tasks', () => {
    expect(parseCliArgs(['exec', '--no-save', 'commit changes'])).toMatchObject({
      mode: 'exec',
      json: false,
      noSave: true,
      prompt: 'commit changes',
    });
    expect(parseCliArgs(['exec', 'commit changes'])).toMatchObject({
      mode: 'exec',
      json: false,
      noSave: false,
    });
  });

  it('parses headless compact invocations', () => {
    expect(parseCliArgs(['compact', '--session', 'session-1', '--dir', '/work', '--force'])).toEqual({
      mode: 'compact',
      sessionId: 'session-1',
      cwd: '/work',
      force: true,
      pruneOnly: false,
      toolResultsOnly: false,
      format: 'json',
    });
    expect(parseCliArgs(['compact', '--session=abc'])).toMatchObject({
      mode: 'compact',
      sessionId: 'abc',
      force: false,
      pruneOnly: false,
      toolResultsOnly: false,
    });
    expect(parseCliArgs(['compact', '--session=abc', '--prune-only'])).toMatchObject({
      mode: 'compact',
      sessionId: 'abc',
      pruneOnly: true,
    });
    expect(parseCliArgs(['compact', '--session=abc', '--tool-results-only'])).toMatchObject({
      mode: 'compact',
      sessionId: 'abc',
      toolResultsOnly: true,
    });
    expect(parseCliArgs(['compact'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['compact', '--nope', 'x'])).toMatchObject({ mode: 'error' });
  });

  it('parses headless commit invocations', () => {
    expect(parseCliArgs(['commit', '--dir', '/work'])).toEqual({
      mode: 'commit',
      cwd: '/work',
    });
    expect(parseCliArgs(['commit', '--dir=/work', '--format=json'])).toEqual({ mode: 'commit', cwd: '/work' });
    expect(parseCliArgs(['commit', '--dir=/work'])).toMatchObject({
      mode: 'commit',
      cwd: '/work',
    });
    expect(parseCliArgs(['commit'])).toEqual({ mode: 'commit', cwd: undefined });
    expect(parseCliArgs(['commit', '--format=yaml'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['commit', '--session=abc'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['commit', '--nope'])).toMatchObject({ mode: 'error' });
  });

  // 配置页按钮走这个隐藏入口：它必须和 `--plugin` / `--action` 一起出现，缺一个就说清楚
  it('parses plugin-action invocations', () => {
    expect(
      parseCliArgs(['plugin-action', '--plugin=video', '--action=check', '--dir', '/project with spaces']),
    ).toMatchObject({
      mode: 'plugin-action',
      cwd: '/project with spaces',
    });
    expect(
      parseCliArgs([
        'plugin-action',
        '--plugin=sample-plugin',
        '--action=register',
        '--values={"serviceUrl":"https://x"}',
      ]),
    ).toEqual({
      mode: 'plugin-action',
      pluginId: 'sample-plugin',
      action: 'register',
      values: { serviceUrl: 'https://x' },
    });
    expect(parseCliArgs(['plugin-action', '--plugin', 'sample-plugin', '--action', 'register'])).toEqual({
      mode: 'plugin-action',
      pluginId: 'sample-plugin',
      action: 'register',
      values: undefined,
    });
    expect(parseCliArgs(['plugin-action', '--action=register'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['plugin-action', '--plugin=sample-plugin'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['plugin-action', '--plugin=a', '--action=b', '--values=nope'])).toMatchObject({
      mode: 'error',
    });
  });

  it('accepts a Multica prompt whose first character is a dash', () => {
    expect(parseCliArgs(['exec', '- fix the checklist'])).toMatchObject({
      mode: 'exec',
      prompt: '- fix the checklist',
    });
    expect(parseCliArgs(['exec', '--', '--help'])).toMatchObject({
      mode: 'exec',
      prompt: '--help',
    });
  });

  it('rejects missing prompts and invalid counts', () => {
    expect(parseCliArgs(['exec'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['exec', '--max-turns=0', 'hi'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['exec', '--mcp-init-timeout-ms=0', 'hi'])).toMatchObject({
      mode: 'error',
    });
    expect(parseCliArgs(['exec', '--mcp-init-timeout-ms=1.5', 'hi'])).toMatchObject({
      mode: 'error',
    });
    expect(parseCliArgs(['run', '--format=json', 'hi'])).toMatchObject({ mode: 'interactive' });
  });

  it('accepts codex app-server transport flags (Multica --listen)', () => {
    expect(parseCliArgs(['app-server', '--listen', 'stdio://', '--dir', '/work'])).toMatchObject({
      mode: 'app-server',
      cwd: '/work',
    });
    expect(parseCliArgs(['app-server', '--listen=stdio://', '--model', 'openai/gpt-5'])).toMatchObject({
      mode: 'app-server',
      model: 'openai/gpt-5',
    });
    expect(parseCliArgs(['app-server', '--stdio'])).toMatchObject({ mode: 'app-server' });
    expect(parseCliArgs(['app-server', '--listen', 'stdio://', '--nope'])).toMatchObject({
      mode: 'error',
    });
  });

  it('carries the derived-session parent through app-server', () => {
    expect(parseCliArgs(['app-server', '--parent', 'session-123'])).toMatchObject({
      mode: 'app-server',
      parentSessionId: 'session-123',
    });
  });

  it('parses launch metadata for exec and app-server', () => {
    expect(
      parseCliArgs([
        'exec',
        '--title',
        'D-Chat 消息处理',
        '--thread',
        '消息处理',
        '--tag',
        '消息',
        '--tag=自动化',
        '处理这条消息',
      ]),
    ).toMatchObject({
      mode: 'exec',
      prompt: '处理这条消息',
      title: 'D-Chat 消息处理',
      thread: '消息处理',
      tags: ['消息', '自动化'],
    });
    expect(
      parseCliArgs([
        'app-server',
        '--title=D-Chat',
        '--thread=thread-1',
        '--tag',
        '待办',
        '--tag',
        '消息',
      ]),
    ).toMatchObject({
      mode: 'app-server',
      title: 'D-Chat',
      thread: 'thread-1',
      tags: ['待办', '消息'],
    });
    expect(parseCliArgs(['exec', '--title', '   ', 'hi'])).toMatchObject({ mode: 'error' });
    expect(parseCliArgs(['exec', '--tag', '', 'hi'])).toMatchObject({ mode: 'error' });
  });

  it('enables the ask-only host capability for remote hosts', () => {
    expect(parseCliArgs(['app-server', '--dir', '/work'])).toMatchObject({ mode: 'app-server', askHost: false });
    expect(parseCliArgs(['app-server', '--ask-host', '--dir', '/work'])).toMatchObject({
      mode: 'app-server',
      askHost: true,
      cwd: '/work',
    });
  });

  // 远程会话宿主画菜单，但不是一个桌面端：这个开关只多开一面会话菜单能力。
  it('enables the session-menu host capability for remote hosts', () => {
    expect(parseCliArgs(['app-server', '--dir', '/work'])).toMatchObject({
      mode: 'app-server',
      sessionMenuHost: false,
    });
    expect(parseCliArgs(['app-server', '--session-menu-host', '--ask-host', '--dir', '/work'])).toMatchObject({
      mode: 'app-server',
      sessionMenuHost: true,
      askHost: true,
      cwd: '/work',
    });
  });

  it('accepts a codex exec invocation verbatim', () => {
    expect(
      parseCliArgs([
        'exec',
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
        '--model',
        'gpt-5.5',
        '--json',
        '--enable',
        'unified_exec',
        '-c',
        'model_reasoning_effort=high',
        '-c',
        'web_search=disabled',
        '--',
        'Fix the failing test',
      ]),
    ).toEqual({
      mode: 'exec',
      json: true,
      prompt: 'Fix the failing test',
      sessionId: undefined,
      cwd: undefined,
      model: 'gpt-5.5',
      variant: 'high',
      role: undefined,
      maxTurns: undefined,
      thinking: false,
      noSave: false,
      dangerouslySkipPermissions: true,
      mcpConfigPath: undefined,
      strictMcpConfig: false,
      mcpInitTimeoutMs: undefined,
      title: undefined,
      thread: undefined,
      tags: [],
    });
  });

  it('passes codex effort values through without renaming them', () => {
    // `minimal` / `max` 是模型自己的档位名：折算成 low / xhigh 会改变用户选的那一档。
    expect(parseCliArgs(['exec', '-c', 'model_reasoning_effort=minimal', 'hi'])).toMatchObject({
      variant: 'minimal',
    });
    expect(parseCliArgs(['exec', '-cmodel_reasoning_effort=max', 'hi'])).toMatchObject({
      variant: 'max',
    });
    expect(parseCliArgs(['exec', '-c', 'model_reasoning_summary=auto', 'hi'])).toMatchObject({
      thinking: true,
    });
    expect(parseCliArgs(['exec', '-c', 'model_reasoning_summary=none', 'hi'])).toMatchObject({
      thinking: false,
    });
    expect(parseCliArgs(['exec', '-c', 'sandbox_workspace_write.network_access=true', 'hi'])).toMatchObject({
      mode: 'exec',
      variant: undefined,
    });
    expect(parseCliArgs(['exec', '-c'])).toMatchObject({ mode: 'error' });
  });

  it('treats codex --cd as the working directory', () => {
    expect(parseCliArgs(['exec', '--cd', '/work/task', 'hi'])).toMatchObject({
      mode: 'exec',
      cwd: '/work/task',
    });
    expect(parseCliArgs(['exec', '--cd=/work/task', 'hi'])).toMatchObject({
      mode: 'exec',
      cwd: '/work/task',
    });
  });
});
