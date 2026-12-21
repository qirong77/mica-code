import { describe, expect, it } from 'vitest';
import mitt from 'mitt';
import type { CodexExecEvent } from '@packages/mica-runtime/index.js';
import type { AgentRuntime, AgentRuntimeEvents } from '../agent/AgentRuntime.js';
import { attachCodexExecProjector } from './CodexExecProjector.js';

function createAgent() {
  const events = mitt<AgentRuntimeEvents>();
  return { events } as unknown as AgentRuntime & { events: typeof events };
}

describe('attachCodexExecProjector', () => {
  it('projects turn lifecycle, agent text, reasoning and tool calls as ThreadEvent JSONL', () => {
    const agent = createAgent();
    const emitted: CodexExecEvent[] = [];
    const projector = attachCodexExecProjector(agent, { write: (event) => emitted.push(event) }, 'session-1', {
      thinking: true,
    });

    agent.events.emit('thinking', 'let me think');
    agent.events.emit('text', 'hello ');
    agent.events.emit('text', 'world');
    agent.events.emit('toolCall', { id: 't1', name: 'read_file', args: '{"path":"a.ts"}' });
    agent.events.emit('toolResult', { id: 't1', name: 'read_file', result: 'file contents' });
    agent.events.emit('usage', {
      provider: 'openai_responses',
      turnId: 1,
      requestIndex: 0,
      messageCount: 2,
      model: 'gpt',
      inputTokens: 10,
      cachedInputTokens: 4,
      outputTokens: 5,
      totalTokens: 15,
      paidTokenRate: 1,
    });

    const text = projector.completeText('hello world');
    projector.dispose();

    expect(text).toBe('hello world');
    expect(emitted).toEqual([
      { type: 'thread.started', thread_id: 'session-1' },
      { type: 'turn.started' },
      { type: 'item.updated', item: { id: 'reasoning', type: 'reasoning', text: 'let me think' } },
      { type: 'item.updated', item: { id: 'agent-message', type: 'agent_message', text: 'hello ' } },
      { type: 'item.updated', item: { id: 'agent-message', type: 'agent_message', text: 'hello world' } },
      {
        type: 'item.started',
        item: {
          id: 't1',
          type: 'command_execution',
          command: 'read_file {"path":"a.ts"}',
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          id: 't1',
          type: 'command_execution',
          command: 'read_file {"path":"a.ts"}',
          aggregated_output: 'file contents',
          exit_code: 0,
          status: 'completed',
        },
      },
      {
        type: 'item.completed',
        item: { id: 'agent-message', type: 'agent_message', text: 'hello world' },
      },
    ]);

    expect(projector.getUsage()).toMatchObject({
      input_tokens: 6,
      cached_input_tokens: 4,
      output_tokens: 5,
    });
  });

  it('omits reasoning items when thinking is disabled', () => {
    const agent = createAgent();
    const emitted: CodexExecEvent[] = [];
    const projector = attachCodexExecProjector(agent, { write: (event) => emitted.push(event) }, 's', {});

    agent.events.emit('thinking', 'hidden');
    agent.events.emit('text', 'answer');
    projector.completeText('answer');
    projector.dispose();

    const types = emitted.map((event) => (event.type === 'item.updated' ? event.item.type : event.type));
    expect(types).not.toContain('reasoning');
    expect(types).toContain('agent_message');
  });

  it('projects run_shell with the actual command and its exit code', () => {
    const agent = createAgent();
    const emitted: CodexExecEvent[] = [];
    const projector = attachCodexExecProjector(agent, { write: (event) => emitted.push(event) }, 's', {});

    const args = JSON.stringify({ command: 'python3 -m unittest discover -s tests' });
    agent.events.emit('toolCall', { id: 'shell-1', name: 'run_shell', args });
    agent.events.emit('toolResult', {
      id: 'shell-1',
      name: 'run_shell',
      result: [
        '[command]',
        'command: "python3 -m unittest discover -s tests"',
        'cwd: /workspace',
        'shell: /bin/sh',
        'timeout_ms: 30000',
        'duration_ms: 12',
        'exit_code: 0',
        'signal: null',
        'timed_out: false',
        'aborted: false',
        'stream_output_truncated: false',
        'stdout_truncated: false',
        'stderr_truncated: false',
        '',
        '[stdout]',
        'OK',
        '',
        '[stderr]',
        '(empty)',
      ].join('\n'),
    });
    projector.dispose();

    const started = emitted.find((event) => event.type === 'item.started');
    const completed = emitted.find((event) => event.type === 'item.completed');
    expect(started && started.type === 'item.started' ? started.item : undefined).toEqual({
      id: 'shell-1',
      type: 'command_execution',
      command: 'python3 -m unittest discover -s tests',
      aggregated_output: '',
      exit_code: null,
      status: 'in_progress',
    });
    expect(completed && completed.type === 'item.completed' ? completed.item : undefined).toEqual({
      id: 'shell-1',
      type: 'command_execution',
      command: 'python3 -m unittest discover -s tests',
      aggregated_output: expect.stringContaining('[stdout]'),
      exit_code: 0,
      status: 'completed',
    });
  });

  it('marks non-zero, timed-out and aborted run_shell results as failed', () => {
    const agent = createAgent();
    const emitted: CodexExecEvent[] = [];
    const projector = attachCodexExecProjector(agent, { write: (event) => emitted.push(event) }, 's', {});
    const shellResult = (exitCode: string, timedOut = 'false', aborted = 'false') =>
      [
        '[command]',
        'command: "false"',
        'cwd: /workspace',
        'shell: /bin/sh',
        'timeout_ms: 30000',
        'duration_ms: 12',
        `exit_code: ${exitCode}`,
        'signal: null',
        `timed_out: ${timedOut}`,
        `aborted: ${aborted}`,
        'stream_output_truncated: false',
        'stdout_truncated: false',
        'stderr_truncated: false',
        '',
        '[stdout]',
        '(empty)',
        '',
        '[stderr]',
        '(empty)',
      ].join('\n');

    agent.events.emit('toolCall', { id: 'c1', name: 'run_shell', args: '{"command":"false"}' });
    agent.events.emit('toolResult', { id: 'c1', name: 'run_shell', result: shellResult('7') });
    agent.events.emit('toolCall', { id: 'c2', name: 'run_shell', args: '{"command":"sleep 1"}' });
    agent.events.emit('toolResult', { id: 'c2', name: 'run_shell', result: shellResult('null', 'true') });
    agent.events.emit('toolCall', { id: 'c3', name: 'run_shell', args: '{"command":"sleep 2"}' });
    agent.events.emit('toolResult', { id: 'c3', name: 'run_shell', result: shellResult('null', 'false', 'true') });
    agent.events.emit('toolCall', { id: 'c4', name: 'run_shell', args: '{"command":"ls"}' });
    agent.events.emit('toolResult', {
      id: 'c4',
      name: 'run_shell',
      result: '工具 run_shell 输入校验失败：cwd is not accessible',
    });
    projector.dispose();

    const completed = emitted.filter((event) => event.type === 'item.completed');
    const outcomes = completed.map((event) =>
      event.type === 'item.completed'
        ? {
            id: event.item.id,
            command: event.item.type === 'command_execution' ? event.item.command : undefined,
            exitCode: event.item.type === 'command_execution' ? event.item.exit_code : undefined,
            status: event.item.type === 'command_execution' ? event.item.status : undefined,
          }
        : undefined,
    );
    expect(outcomes).toEqual([
      { id: 'c1', command: 'false', exitCode: 7, status: 'failed' },
      { id: 'c2', command: 'sleep 1', exitCode: null, status: 'failed' },
      { id: 'c3', command: 'sleep 2', exitCode: null, status: 'failed' },
      { id: 'c4', command: 'ls', exitCode: null, status: 'failed' },
    ]);
  });

  it('matches id-less tool calls and results in FIFO order and marks tool failures', () => {
    const agent = createAgent();
    const emitted: CodexExecEvent[] = [];
    const projector = attachCodexExecProjector(agent, { write: (event) => emitted.push(event) }, 's', {});

    agent.events.emit('toolCall', { name: 'read_file', args: '{"path":"a.ts"}' });
    agent.events.emit('toolCall', { name: 'read_file', args: '{"path":"b.ts"}' });
    agent.events.emit('toolResult', { name: 'read_file', result: 'A' });
    agent.events.emit('toolResult', { name: 'read_file', result: 'B' });
    agent.events.emit('toolCall', { id: 'p1', name: 'apply_patch', args: '{"patch":"..."}' });
    agent.events.emit('toolResult', { id: 'p1', name: 'apply_patch', result: 'apply_patch 失败：patch 不能为空' });
    projector.dispose();

    const completed = emitted.filter(
      (event): event is Extract<CodexExecEvent, { type: 'item.completed' }> =>
        event.type === 'item.completed' && event.item.type === 'command_execution',
    );
    expect(
      completed.map((event) => ({
        command: event.item.type === 'command_execution' ? event.item.command : '',
        status: event.item.type === 'command_execution' ? event.item.status : '',
        exitCode: event.item.type === 'command_execution' ? event.item.exit_code : '',
      })),
    ).toEqual([
      { command: 'read_file {"path":"a.ts"}', status: 'completed', exitCode: 0 },
      { command: 'read_file {"path":"b.ts"}', status: 'completed', exitCode: 0 },
      { command: 'apply_patch {"patch":"..."}', status: 'failed', exitCode: null },
    ]);
  });
});
