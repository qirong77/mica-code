import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MICA_QUEUE_NOTIFICATIONS } from '@packages/mica-runtime/index.js';
import {
  codexInputToRuntimePayload,
  projectBackgroundTask,
  projectBackgroundTasks,
  projectSubagentTaskDetail,
  projectSubagentTasks,
  sessionMenuRequestError,
  turnEventToQueueNotification,
  ClientRollbackNegotiation,
  toCloudSubagentTaskRecord,
} from './runAppServer.js';
import type { HeadlessTurnEvent } from '../runtime/HeadlessTurnExecutor.js';
import type { BackgroundTaskMeta } from '@packages/mica-tools/index.js';
import type { SubagentTaskRecord } from '../agents/SubagentTaskManager.js';

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('per-turn rollback negotiation', () => {
  it('keeps only cloud-recoverable subagent state, never task output or transcript', () => {
    const task = {
      id: 'task', description: 'd', prompt: 'p'.repeat(20_000), subagent_type: 'test', model: 'm', effort: 'low' as const,
      status: 'completed' as const, started_at: '2026-01-01T00:00:00.000Z', result: 'large result',
      timeline: [{ id: 't', kind: 'text' as const, text: 'transcript', at: '2026-01-01T00:00:00.000Z' }],
      usage: { records: 1, inputTokens: 1, outputTokens: 2, cachedInputTokens: 0, totalTokens: 3 },
    } satisfies SubagentTaskRecord;
    const saved = toCloudSubagentTaskRecord(task);
    expect(saved).not.toHaveProperty('result');
    expect(saved).not.toHaveProperty('timeline');
    expect((saved.prompt as string).length).toBe(1_500);
    expect(saved.usage).toEqual(task.usage);
  });

  it('inherits capabilities for automatic turns and replaces them for a new explicit request', async () => {
    const negotiation = new ClientRollbackNegotiation();
    const initial = { id: 'a', text: 'a', source: 'ui' as const, createdAt: 1 };
    const automatic = { id: 'b', text: 'b', source: 'plugin' as const, createdAt: 2 };
    const otherClient = { id: 'c', text: 'c', source: 'ui' as const, createdAt: 3 };
    await negotiation.withRequest(initial, { micaTextRollback: true, micaThinkingRollback: true }, async () => {
      expect(negotiation.forTurn(initial)).toEqual({ textRollback: true, thinkingRollback: true });
    });
    expect(negotiation.forTurn(automatic)).toEqual({ textRollback: true, thinkingRollback: true });
    await negotiation.withRequest(otherClient, { micaTextRollback: 'true', micaThinkingRollback: 1 }, async () => {
      expect(negotiation.forTurn(otherClient)).toEqual({ textRollback: false, thinkingRollback: false });
    });
    expect(negotiation.forTurn(automatic)).toEqual({ textRollback: false, thinkingRollback: false });
    negotiation.reset();
    expect(negotiation.forTurn(automatic)).toEqual({ textRollback: false, thinkingRollback: false });
  });

  it('does not apply an unstarted or rejected request to an unrelated turn', async () => {
    const negotiation = new ClientRollbackNegotiation();
    const requested = { id: 'a', text: 'a', source: 'ui' as const, createdAt: 1 };
    const automatic = { id: 'b', text: 'b', source: 'plugin' as const, createdAt: 2 };
    await expect(negotiation.withRequest(requested, { micaThinkingRollback: true }, async () => {
      expect(negotiation.forTurn(automatic)).toEqual({ textRollback: false, thinkingRollback: false });
      throw new Error('start failed');
    })).rejects.toThrow('start failed');
    expect(negotiation.forTurn(automatic)).toEqual({ textRollback: false, thinkingRollback: false });
  });
});

describe('Codex multimodal input compatibility', () => {
  it('keeps text and converts data-url images into provider content blocks', async () => {
    const result = await codexInputToRuntimePayload([
      { type: 'text', text: '请描述这张图' },
      { type: 'image', url: `data:image/png;base64,${ONE_PIXEL_PNG}` },
    ]);

    expect(result.text).toContain('请描述这张图');
    expect(result.content).toEqual([
      { type: 'text', text: '请描述这张图' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: ONE_PIXEL_PNG } },
    ]);
  });

  it('rejects malformed image inputs instead of silently dropping them', async () => {
    await expect(codexInputToRuntimePayload([{ type: 'image', url: 'not-an-image' }])).rejects.toThrow(
      'local path or image URL',
    );
  });
});

describe('Codex local image input compatibility', () => {
  it('loads localImage paths into the same normalized content shape', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mica-codex-image-'));
    const imagePath = join(directory, 'input.png');
    writeFileSync(imagePath, Buffer.from(ONE_PIXEL_PNG, 'base64'));
    try {
      const result = await codexInputToRuntimePayload([{ type: 'localImage', path: imagePath }]);
      expect(result.content).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: ONE_PIXEL_PNG } },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

const input = {
  id: 'msg-abc-123',
  text: 'second message injected',
  source: 'ui' as const,
  createdAt: 1234,
  queueMode: 'after_iteration' as const,
};

describe('turnEventToQueueNotification (mica/queue extension)', () => {
  it('maps queued to mica/queue/queued with the input and pending list', () => {
    const event: HeadlessTurnEvent = {
      type: 'queued',
      input,
      position: 1,
      pending: [input],
    };
    const result = turnEventToQueueNotification(event, 's1');
    expect(result).toEqual({
      method: MICA_QUEUE_NOTIFICATIONS.queued,
      params: {
        threadId: 's1',
        input: { id: 'msg-abc-123', text: 'second message injected', source: 'ui', queueMode: 'after_iteration' },
        position: 1,
        pending: [{ id: 'msg-abc-123', text: 'second message injected', source: 'ui', queueMode: 'after_iteration' }],
      },
    });
  });

  it('maps dequeue to mica/queue/dequeue with an empty pending list', () => {
    const event: HeadlessTurnEvent = { type: 'dequeue', input };
    const result = turnEventToQueueNotification(event, 's1');
    expect(result).toEqual({
      method: MICA_QUEUE_NOTIFICATIONS.dequeue,
      params: {
        threadId: 's1',
        input: { id: 'msg-abc-123', text: 'second message injected', source: 'ui', queueMode: 'after_iteration' },
        pending: [],
      },
    });
  });

  it('maps queue:changed to mica/queue/changed with the pending list', () => {
    const event: HeadlessTurnEvent = { type: 'queue:changed', pending: [] };
    expect(turnEventToQueueNotification(event, 's1')).toEqual({
      method: MICA_QUEUE_NOTIFICATIONS.changed,
      params: { threadId: 's1', pending: [] },
    });
  });

  it('returns null for non-queue events', () => {
    expect(
      turnEventToQueueNotification({ type: 'turn:start', input: { ...input, queueMode: undefined } }, 's1'),
    ).toBeNull();
  });
});

describe('task snapshot projection (mica task extension)', () => {
  const task = (partial: Partial<BackgroundTaskMeta> = {}): BackgroundTaskMeta => ({
    id: 'abc123',
    command: 'npm run dev',
    cwd: '/tmp/proj',
    shell: '/bin/bash',
    output_path: '/tmp/tasks/abc123.out',
    status: 'running',
    started_at: '2026-08-06T00:00:00.000Z',
    output_limit_bytes: 100_000,
    owner_pid: 42,
    owner_id: 'owner',
    ...partial,
  });

  it('surfaces active tasks and hides all ended tasks', () => {
    const result = projectBackgroundTasks([
      task({ status: 'starting' }),
      task({ id: 'running-1', status: 'running', exit_code: null }),
      task({ id: 'done', status: 'finished', exit_code: 0, finished_at: '2026-08-06T00:01:00.000Z' }),
      task({ id: 'failed', status: 'failed' }),
      task({ id: 'nonzero', status: 'finished', exit_code: 2, finished_at: '2026-08-06T00:02:00.000Z' }),
      task({ id: 'killed', status: 'killed', signal: 'SIGTERM' }),
    ]);
    expect(result.map((item) => item.id)).toEqual(['abc123', 'running-1']);
    expect(result[0]).toEqual({
      id: 'abc123',
      command: 'npm run dev',
      cwd: '/tmp/proj',
      shell: '/bin/bash',
      status: 'starting',
      startedAt: '2026-08-06T00:00:00.000Z',
    });
  });

  it('retains active background tasks regardless of the number of finished tasks', () => {
    const finished = Array.from({ length: 21 }, (_, index) => task({
      id: `finished-${index}`,
      status: 'finished',
      exit_code: 1,
      finished_at: new Date(Date.UTC(2026, 7, 6, 0, index)).toISOString(),
    }));
    const result = projectBackgroundTasks([...finished, task({ id: 'active' })]);
    expect(result.map((item) => item.id)).toEqual(['active']);
  });

  it('carries finish metadata when present', () => {
    const result = projectBackgroundTasks([
      task({
        id: 'x',
        status: 'running',
        finished_at: '2026-08-06T00:02:00.000Z',
        exit_code: 2,
        signal: 'SIGTERM',
      }),
    ]);
    expect(result[0]).toMatchObject({
      id: 'x',
      finishedAt: '2026-08-06T00:02:00.000Z',
      exitCode: 2,
      signal: 'SIGTERM',
    });
  });

  it('projects a single finished task keeping finish metadata for the output view', () => {
    // The on-demand output request uses the same projector as snapshots.
    const result = projectBackgroundTask(
      task({
        id: 'done',
        status: 'finished',
        finished_at: '2026-08-06T00:01:00.000Z',
        exit_code: 0,
      }),
    );
    expect(result).toEqual({
      id: 'done',
      command: 'npm run dev',
      cwd: '/tmp/proj',
      shell: '/bin/bash',
      status: 'finished',
      startedAt: '2026-08-06T00:00:00.000Z',
      finishedAt: '2026-08-06T00:01:00.000Z',
      exitCode: 0,
    });
  });

  it('projects running subagents with nested activities', () => {
    const record = (partial: Partial<SubagentTaskRecord>): SubagentTaskRecord => ({
      id: 'task-1',
      description: 'find usages',
      subagent_type: 'Explore',
      model: 'gpt-5',
      effort: 'medium',
      status: 'running',
      started_at: '2026-08-06T00:00:00.000Z',
      ...partial,
    });
    const result = projectSubagentTasks([
      record({
        id: 'task-1',
        parent_task_id: 'task-0',
        activities: [
          { id: 'a1', summary: 'searching', toolName: 'grep_search', startedAt: '2026-08-06T00:00:01.000Z' },
        ],
      }),
      record({ id: 'task-2', status: 'completed', finished_at: '2026-08-06T00:01:00.000Z' }),
      record({ id: 'task-3', status: 'killed', error: 'Parent turn finished.', finished_at: '2026-08-06T00:02:00.000Z' }),
      record({
        id: 'task-4',
        status: 'killed',
        interrupted: true,
        error: 'Parent turn was aborted.',
        finished_at: '2026-08-06T00:03:00.000Z',
      }),
      record({ id: 'maintenance', activity: 'maintenance', subagent_type: 'internal-memory' }),
    ]);
    expect(result).toEqual([
      {
        taskId: 'task-1',
        parentTaskId: 'task-0',
        subagentType: 'Explore',
        description: 'find usages',
        status: 'running',
        startedAt: '2026-08-06T00:00:00.000Z',
        activities: [
          { id: 'a1', summary: 'searching', toolName: 'grep_search', startedAt: '2026-08-06T00:00:01.000Z' },
        ],
      },
    ]);
  });

  it('projects every running subagent and no finished one', () => {
    const base: SubagentTaskRecord = {
      id: 'running', description: 'find usages', subagent_type: 'Explore', model: 'gpt-5',
      effort: 'medium', status: 'running', started_at: '2026-08-06T00:00:00.000Z',
    };
    // 结束的任务记录留在盘上供 detail / restart，但不占 dock 的任何一行。
    const failed = Array.from({ length: 3 }, (_, index) => ({
      ...base,
      id: `failed-${index}`,
      status: 'failed' as const,
      finished_at: new Date(Date.UTC(2026, 7, 6, 0, index)).toISOString(),
    }));
    const result = projectSubagentTasks([...failed, base]);
    expect(result).toHaveLength(1);
    expect(result.map((item) => item.taskId)).toContain('running');
  });
});

describe('subagent task detail projection (mica task extension)', () => {
  const record = (partial: Partial<SubagentTaskRecord> = {}): SubagentTaskRecord => ({
    id: 'task-1',
    description: 'find usages',
    prompt: 'grep for it',
    subagent_type: 'Explore',
    model: 'gpt-5',
    effort: 'medium',
    status: 'running',
    started_at: '2026-08-06T00:00:00.000Z',
    ...partial,
  });

  it('copies the timeline, usage numbers and truncation flag', () => {
    const detail = projectSubagentTaskDetail(
      record({
        max_turns: 8,
        context_mode: 'recent',
        write_mode: 'owned_paths',
        owned_paths: ['src/a.ts'],
        context_files: ['src/b.ts'],
        timeline: [
          { id: 'thinking', kind: 'thinking', text: 'hmm', at: '2026-08-06T00:00:01.000Z' },
          {
            id: 'tool:call-1',
            kind: 'tool',
            text: '{"file_path":"a.ts"}',
            toolName: 'read_file',
            at: '2026-08-06T00:00:02.000Z',
          },
        ],
        timeline_truncated: true,
        usage: { records: 2, inputTokens: 10, outputTokens: 20, cachedInputTokens: 3, totalTokens: 30 },
      }),
    );

    expect(detail).toMatchObject({
      taskId: 'task-1',
      subagentType: 'Explore',
      description: 'find usages',
      status: 'running',
      startedAt: '2026-08-06T00:00:00.000Z',
      model: 'gpt-5',
      effort: 'medium',
      maxTurns: 8,
      contextMode: 'recent',
      writeMode: 'owned_paths',
      ownedPaths: ['src/a.ts'],
      contextFiles: ['src/b.ts'],
      prompt: 'grep for it',
      timelineTruncated: true,
      usage: { records: 2, inputTokens: 10, outputTokens: 20, cachedInputTokens: 3, totalTokens: 30 },
    });
    expect(detail.timeline?.map((entry) => entry.id)).toEqual(['thinking', 'tool:call-1']);
    expect(detail.timeline?.[1]).toMatchObject({ kind: 'tool', toolName: 'read_file' });
  });

  it('omits absent optional fields and keeps finishedAt for a completed task', () => {
    const detail = projectSubagentTaskDetail(
      record({ id: 'task-2', status: 'completed', finished_at: '2026-08-06T00:05:00.000Z' }),
    );
    expect(detail.finishedAt).toBe('2026-08-06T00:05:00.000Z');
    expect(detail).not.toHaveProperty('timeline');
    expect(detail).not.toHaveProperty('timelineTruncated');
    expect(detail).not.toHaveProperty('usage');
    expect(detail).not.toHaveProperty('ownedPaths');
    expect(detail).not.toHaveProperty('maxTurns');
  });

  it('truncates a long result at 40k characters keeping the head', () => {
    const long = 'a'.repeat(40_001);
    const detail = projectSubagentTaskDetail(record({ status: 'completed', result: long }));
    expect(detail.result).toBe(`${'a'.repeat(40_000)}\n…[truncated]`);
  });

  it('leaves a result at or below the cap untouched', () => {
    const exact = 'b'.repeat(40_000);
    const detail = projectSubagentTaskDetail(record({ status: 'completed', result: exact }));
    expect(detail.result).toBe(exact);
  });
});

describe('session menu request gating (mica/sessionMenu/run)', () => {
  const base = { action: 'quick', sessionId: 's1', requireThreadId: false, declaredActions: ['quick', 'model'] };

  it('accepts a declared action on the session the host serves', () => {
    expect(sessionMenuRequestError(base)).toBeNull();
    // 桌面端的页面一直不带 threadId：这条请求就是「现在这条会话」。
    expect(sessionMenuRequestError({ ...base, requireThreadId: false })).toBeNull();
    // 带了就必须对得上，对得上就没问题。
    expect(sessionMenuRequestError({ ...base, threadId: 's1' })).toBeNull();
  });

  // 远程宿主同一个客户端手里可能有好几条会话：不带就不知道压哪一条，不能猜。
  it('requires a thread id from a session-menu host', () => {
    expect(sessionMenuRequestError({ ...base, requireThreadId: true })).toContain('threadId');
  });

  // 压错一条会话是不可逆的：指向别的会话时宁可拒绝。
  it('rejects a thread id that is not the session this host serves', () => {
    expect(sessionMenuRequestError({ ...base, threadId: 's2' })).toContain('会话不匹配');
    expect(sessionMenuRequestError({ ...base, threadId: 's2', requireThreadId: true })).toContain('会话不匹配');
  });

  // 清单是「有哪些项」的唯一事实来源：没声明的动作不该转发给插件。
  it('rejects actions the manifest never declared', () => {
    expect(sessionMenuRequestError({ ...base, action: 'handoff' })).toContain('handoff');
  });

  it('does not invent an allowlist when the plugin has no manifest', () => {
    expect(sessionMenuRequestError({ action: 'anything', sessionId: 's1', requireThreadId: false })).toBeNull();
  });
});
