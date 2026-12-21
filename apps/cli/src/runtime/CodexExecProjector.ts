import type { AgentUsageRecord } from '@packages/mica-agent/index.js';
import { emptyCodexExecUsage, type CodexExecEventWriter, type CodexExecUsage } from '@packages/mica-runtime/index.js';
import type { AgentRuntime, AgentRuntimeEvents } from '../agent/AgentRuntime.js';

type ProjectorHandlers = {
  [K in Exclude<
    keyof AgentRuntimeEvents,
    'textAttemptStart' | 'textRollback' | 'thinkingCheckpoint' | 'thinkingRollback' | 'thinkingReset' | 'toolSchemas'
  >]: (payload: AgentRuntimeEvents[K]) => void;
};

export type CodexExecProjector = {
  completeText(finalText: string): string;
  dispose(): void;
  getText(): string;
  getUsage(): CodexExecUsage;
};

type PendingToolCalls = {
  byId: Map<string, string>;
  byName: Map<string, string[]>;
};

type ToolOutcome = {
  exitCode: number | null;
  status: 'completed' | 'failed';
};

export function attachCodexExecProjector(
  agent: AgentRuntime,
  writer: CodexExecEventWriter,
  threadId: string,
  options: { thinking?: boolean } = {},
): CodexExecProjector {
  const textParts: string[] = [];
  const usage = emptyCodexExecUsage();
  const pendingToolCalls: PendingToolCalls = { byId: new Map(), byName: new Map() };
  const handlers: ProjectorHandlers = {
    text: (text) => {
      if (!text) return;
      textParts.push(text);
      writer.write({
        type: 'item.updated',
        item: { id: 'agent-message', type: 'agent_message', text: textParts.join('') },
      });
    },
    thinking: (text) => {
      if (!options.thinking || !text) return;
      writer.write({
        type: 'item.updated',
        item: { id: 'reasoning', type: 'reasoning', text },
      });
    },
    toolCall: ({ name, args, id }) => {
      const command = formatToolCommand(name, args);
      rememberToolCall(pendingToolCalls, name, id, command);
      writer.write({
        type: 'item.started',
        item: {
          id: id || `command-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type: 'command_execution',
          command,
          aggregated_output: '',
          exit_code: null,
          status: 'in_progress',
        },
      });
    },
    toolResult: ({ name, result, id }) => {
      const command = takeToolCall(pendingToolCalls, name, id) ?? formatToolCommand(name, '');
      const outcome = classifyToolResult(name, result);
      writer.write({
        type: 'item.completed',
        item: {
          id: id || `command-${Date.now()}`,
          type: 'command_execution',
          command,
          aggregated_output: truncateToolOutput(result),
          exit_code: outcome.exitCode,
          status: outcome.status,
        },
      });
    },
    usage: (record) => addUsage(usage, record),
    // Subagent usage is persisted with the session snapshot; the exec event
    // protocol has no subagent event shape, so projection ignores it.
    subagentUsage: () => undefined,
    status: () => undefined,
  };

  agent.events.on('text', handlers.text);
  agent.events.on('thinking', handlers.thinking);
  agent.events.on('toolCall', handlers.toolCall);
  agent.events.on('toolResult', handlers.toolResult);
  agent.events.on('usage', handlers.usage);

  writer.write({ type: 'thread.started', thread_id: threadId });
  writer.write({ type: 'turn.started' });

  return {
    completeText(finalText) {
      const streamed = textParts.join('');
      if (!finalText || finalText === streamed) {
        const text = streamed || finalText;
        if (text) {
          writer.write({ type: 'item.completed', item: { id: 'agent-message', type: 'agent_message', text } });
        }
        return text;
      }
      if (finalText.startsWith(streamed)) {
        const suffix = finalText.slice(streamed.length);
        if (suffix) handlers.text(suffix);
        const full = streamed + suffix;
        writer.write({ type: 'item.completed', item: { id: 'agent-message', type: 'agent_message', text: full } });
        return full;
      }
      if (!streamed) {
        handlers.text(finalText);
        writer.write({
          type: 'item.completed',
          item: { id: 'agent-message', type: 'agent_message', text: finalText },
        });
        return finalText;
      }
      writer.write({ type: 'item.completed', item: { id: 'agent-message', type: 'agent_message', text: streamed } });
      return streamed;
    },
    getText() {
      return textParts.join('');
    },
    getUsage() {
      return { ...usage };
    },
    dispose() {
      agent.events.off('text', handlers.text);
      agent.events.off('thinking', handlers.thinking);
      agent.events.off('toolCall', handlers.toolCall);
      agent.events.off('toolResult', handlers.toolResult);
      agent.events.off('usage', handlers.usage);
    },
  };
}

function formatToolCommand(name: string, args: string): string {
  if (name === 'run_shell') {
    const command = readShellCommand(args);
    if (command !== undefined) return command;
  }
  return `${name} ${truncateToolArgs(args)}`.trim();
}

function readShellCommand(args: string): string | undefined {
  try {
    const input: unknown = JSON.parse(args);
    if (input && typeof input === 'object') {
      const command = (input as { command?: unknown }).command;
      if (typeof command === 'string' && command.trim()) return command;
    }
  } catch {
    // Non-JSON arguments fall back to the generic "<tool> <args>" command form.
  }
  return undefined;
}

function rememberToolCall(pending: PendingToolCalls, name: string, id: string | undefined, command: string): void {
  if (id) {
    pending.byId.set(id, command);
    return;
  }
  const queue = pending.byName.get(name);
  if (queue) queue.push(command);
  else pending.byName.set(name, [command]);
}

function takeToolCall(pending: PendingToolCalls, name: string, id: string | undefined): string | undefined {
  if (id) {
    const command = pending.byId.get(id);
    if (command !== undefined) {
      pending.byId.delete(id);
      return command;
    }
  }
  return pending.byName.get(name)?.shift();
}

function classifyToolResult(name: string, result: string): ToolOutcome {
  if (name === 'run_shell') return classifyShellResult(result);
  if (isToolFailureText(name, result)) return { exitCode: null, status: 'failed' };
  return { exitCode: 0, status: 'completed' };
}

function classifyShellResult(result: string): ToolOutcome {
  // run_shell's result starts with a structured `[command]` header followed by a
  // blank line and `[stdout]`; stdout itself can contain anything, so only the
  // header is parsed.
  const headerEnd = result.indexOf('\n\n');
  const header = headerEnd === -1 ? result : result.slice(0, headerEnd);
  if (!/^\[command\]\s*$/m.test(header)) return { exitCode: null, status: 'failed' };
  const exitMatch = /^exit_code:[ \t]*(-?\d+|null)[ \t]*$/m.exec(header);
  const exitCode = exitMatch ? (exitMatch[1] === 'null' ? null : Number(exitMatch[1])) : null;
  const failed =
    exitCode !== 0 || /^timed_out:[ \t]*true[ \t]*$/m.test(header) || /^aborted:[ \t]*true[ \t]*$/m.test(header);
  return { exitCode, status: failed ? 'failed' : 'completed' };
}

function isToolFailureText(name: string, result: string): boolean {
  const head = result.trimStart();
  return (
    head.startsWith('工具执行失败:') ||
    head.startsWith(`工具 ${name} 输入校验失败：`) ||
    head.startsWith(`${name} 失败：`)
  );
}

function addUsage(total: CodexExecUsage, usage: AgentUsageRecord): void {
  const cacheRead = Math.max(0, usage.cachedInputTokens ?? 0);
  total.input_tokens += Math.max(0, usage.inputTokens - cacheRead);
  total.cached_input_tokens += cacheRead;
  total.output_tokens += Math.max(0, usage.outputTokens);
  // Mica's provider-neutral usage record currently has no cache-write field.
  total.cache_write_input_tokens += 0;
}

function truncateToolArgs(args: string, maxChars = 512): string {
  return args.length <= maxChars ? args : `${args.slice(0, maxChars)}...`;
}

function truncateToolOutput(result: string, maxChars = 256 * 1024): string {
  if (result.length <= maxChars) return result;
  return `${result.slice(0, maxChars)}\n...[truncated by Mica: ${result.length - maxChars} chars omitted]`;
}
