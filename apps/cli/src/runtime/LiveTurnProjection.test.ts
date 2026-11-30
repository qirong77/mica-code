import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { micaSession, type LiveTurnDisplay } from '@packages/mica-session/index.js';
import { AgentRuntime, type AgentRuntimeSnapshot } from '../agent/AgentRuntime.js';
import { SessionController } from '../session/SessionController.js';
import { HeadlessTurnExecutor } from './HeadlessTurnExecutor.js';
import { LiveTurnProjection } from './LiveTurnProjection.js';
import { LocalRuntimeController } from '../app/adapters/LocalRuntimeController.js';
import { setActiveContext } from '../app/activeContext.js';
import { micaCommands } from '@packages/mica-commands/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';

afterEach(() => {
  vi.useRealTimers();
  setActiveContext(null);
});

function fixture() {
  const snapshot: AgentRuntimeSnapshot = {
    role: 'default',
    providerId: 'test',
    protocol: 'openai_responses',
    model: 'test',
    effort: 'none',
    messageFormat: 'pi-ai-v1',
    messages: [],
    usageHistory: [],
    lastUsage: undefined,
  };
  let history: MicaUiConversationMessage[] = [];
  const agent = new AgentRuntime();
  vi.spyOn(agent, 'getSnapshot').mockReturnValue(snapshot);
  vi.spyOn(agent, 'toConversationMessages').mockImplementation(() => history);
  vi.spyOn(agent, 'isRunning', 'get').mockReturnValue(true);
  const controller = new SessionController({ agent, ui: { restore: () => {} } });
  const id = controller.getCurrentSessionId();
  const livePath = join(micaSession.dir, '.turn-locks', `${id}.live`);
  const read = () => JSON.parse(readFileSync(livePath, 'utf8')) as LiveTurnDisplay & { sequence: number };
  return {
    agent,
    controller,
    snapshot,
    livePath,
    read,
    setHistory: (messages: MicaUiConversationMessage[]) => {
      history = messages;
    },
  };
}

it('rolls back failed attempts, never exports tool payloads, and bounds escaped UTF-8 and rows', () => {
  vi.useFakeTimers();
  const { agent, controller, read, livePath } = fixture();
  const lease = controller.acquireTurnLease()!;
  const live = new LiveTurnProjection(lease, agent, controller);
  try {
    const events = agent.events;
    live.text('kept');
    live.thinking('confirmed');
    events.emit('thinkingCheckpoint');
    events.emit('textAttemptStart');
    live.text('bad'.repeat(60_000));
    live.thinking('failed');
    events.emit('toolCall', { id: 'secret-id', name: 'tool', args: 'secret-args' });
    expect(existsSync(livePath)).toBe(false);
    vi.advanceTimersByTime(250);
    expect(read()).toMatchObject({ sequence: 1, textTruncated: true });
    expect(readFileSync(livePath, 'utf8')).not.toContain('secret');
    events.emit('thinkingRollback');
    events.emit('textRollback');
    vi.advanceTimersByTime(250);
    expect(read()).toMatchObject({ sequence: 2, text: 'kept', activity: [{ kind: 'reasoning', text: 'confirmed' }] });
    expect(read().textTruncated).toBeUndefined();
    events.emit('thinkingReset');
    events.emit('textRollback');
    vi.advanceTimersByTime(2500);
    expect(read()).toMatchObject({ sequence: 3, text: 'kept', activity: [] });
    vi.advanceTimersByTime(2500);
    expect(read().sequence).toBe(3);
    for (let i = 0; i < 45; i++) {
      events.emit('toolCall', { id: `secret${i}`, name: 'tool', args: 'secret-args' });
      events.emit('toolResult', { id: `secret${i}`, name: 'tool', result: '工具执行失败: secret-result' });
      live.thinking('\u0001'.repeat(2000));
    }
    live.text('\u0001'.repeat(150_000) + 'tail');
    vi.advanceTimersByTime(250);
    expect(read().activity).toHaveLength(20);
    expect(read().activity[0]).toMatchObject({ kind: 'tool', status: 'error', finishedAt: expect.any(Number) });
    expect(read().text.endsWith('tail')).toBe(true);
    expect(readFileSync(livePath, 'utf8')).not.toContain('secret');
    expect(readFileSync(livePath).length).toBeLessThan(512 * 1024);
  } finally {
    live.close();
    lease.release();
  }
});

it.each([false, true])('headless publishes only saved turns; no-save=%s', async (noSave) => {
  const { agent, controller, snapshot, livePath, read, setHistory } = fixture();
  let finished!: () => void;
  const idle = new Promise<void>((resolve) => {
    finished = resolve;
  });
  let fail: unknown;
  agent.run = async (_content, opts) => {
    try {
      agent.events.emit('text', 'first');
      agent.events.emit('thinking', 'thought');
      if (noSave) {
        expect((agent.events.all.get('thinking') ?? []).length).toBe(0);
        expect(existsSync(livePath)).toBe(false);
        expect(existsSync(livePath.replace(/\.live$/, '.lock'))).toBe(false);
      } else {
        await vi.waitFor(() => expect(read()).toMatchObject({ baseRevision: 1, savedRevision: 1, text: 'first' }));
        snapshot.activeThinking = {
          providerId: 'test',
          protocol: 'openai_responses',
          model: 'test',
          apiBase: 'private',
          text: 'thought',
        };
        agent.events.emit('thinkingCheckpoint');
        await vi.waitFor(() => expect(read()).toMatchObject({ baseRevision: 1, savedRevision: 2, text: 'first' }));
        setHistory([
          { role: 'user', content: 'input' },
          { role: 'assistant', content: 'first' },
        ]);
        await opts?.onIterationComplete?.();
        agent.events.emit('text', 'second');
        await vi.waitFor(() => expect(read()).toMatchObject({ baseRevision: 3, savedRevision: 3, text: 'second' }));
        await vi.waitFor(() => expect(read().activity[0]).toMatchObject({ text: 'thought' }));
        expect(readFileSync(livePath, 'utf8')).not.toContain('private');
      }
    } catch (error) {
      fail = error;
    }
    return { runId: agent.activeRunId, text: 'done' };
  };
  const executor = new HeadlessTurnExecutor({
    agent,
    sessionController: controller,
    onEvent: () => {},
    save: !noSave,
    onIdle: finished,
  });
  await executor.start({ id: 'input', source: 'ui', text: 'input', content: 'input', createdAt: Date.now() });
  await idle;
  if (fail) throw fail;
  expect(existsSync(livePath)).toBe(false);
  await executor.runIdleMaintenance(async () => {
    expect(existsSync(livePath)).toBe(false);
  }, undefined);
});

it.each([false, true])(
  'keeps the TUI checkpoint on an auxiliary save, not twice at finalization (error=%s)',
  async (error) => {
    const { agent, controller, read, livePath } = fixture();
    const session = {
      uiState: {
        conversationMessages: [],
        pendingInputs: [],
        messageBarMessages: [],
        commandPanelItems: [],
        agentTurnLogItems: [],
        thinkingText: '',
        responseText: '',
      },
    };
    setActiveContext({ agentSessions: { findByAgent: () => session }, uiBridge: { syncAgentStatusItems: () => {} } });
    const runtime = new LocalRuntimeController(
      agent,
      controller,
      new micaCommands.CommandRegistry(),
      new micaPlugin.HookRegistry(),
      new micaPlugin.ServiceContainer(),
    );
    let fail: unknown;
    agent.run = async (_input, opts) => {
      try {
        runtime.appendResponseTextFor(agent, 'first');
        runtime.liveTurnFor(agent)!.text('first');
        await opts?.onIterationComplete?.();
        const revision = controller.load(controller.getCurrentSessionId())!.revision!;
        runtime.appendResponseTextFor(agent, 'second');
        runtime.liveTurnFor(agent)!.text('second');
        session.uiState.conversationMessages.push({ role: 'notice', content: 'auxiliary' } as never);
        controller.saveCurrent({ allowEmpty: true });
        expect(controller.getConversationMessages().filter((m) => m.role === 'assistant')).toHaveLength(1);
        await vi.waitFor(() =>
          expect(read()).toMatchObject({ baseRevision: revision, savedRevision: revision + 1, text: 'second' }),
        );
      } catch (e) {
        fail = e;
      }
      if (error) throw Error('final request failed');
      return { runId: agent.activeRunId, text: 'firstsecond' };
    };
    await runtime.submit('prompt');
    if (fail) throw fail;
    const messages = controller.getConversationMessages().filter((m) => m.role === 'assistant');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toBe(error ? 'first' : 'firstsecond');
    expect(existsSync(livePath)).toBe(false);
  },
);
