import { expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot } from '@packages/mica-diagnostics/index.js';
import { CloudSessionClient, CloudSessionStore } from '@packages/mica-session/cloudSession.js';
import type { PersistedSession } from '@packages/mica-session/sessionStore.js';
import { CompactionService } from '@packages/mica-context/CompactionService.js';
import { assistant, toolBatch, user } from '@packages/mica-context/testFixtures.js';
import { AccountObjects } from '../application/account-objects.js';
import { StorageRepositoryAdapter } from '../application/storage-adapter.js';
import { openUserDatabase, ObjectStore } from '../storage/index.js';
import { createSessionServer } from './server.js';

it('commits a compacted wire prefix, notice, plugins and later append without replacing retained rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mica-sparse-'));
  const db = await openUserDatabase(root, 'u');
  const objects = new AccountObjects(db.sessions, new ObjectStore(root, 'u'));
  const server = createSessionServer({ repository: new StorageRepositoryAdapter(db.sessions, objects), objects }, { token: '' });
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No port');
    const url = `http://127.0.0.1:${addr.port}`;
    let trace: string | null = null;
    const transport = async (target: URL, init: RequestInit) => {
      const response = await fetch(target, init);
      trace = response.headers.get('x-mica-trace');
      expect(trace).toBe(new Headers(init.headers).get('x-mica-trace'));
      return response;
    };
    const client = new CloudSessionClient(url, '', transport as unknown as typeof fetch);
    const store = new CloudSessionStore(client);
    const readBack = () => new CloudSessionStore(new CloudSessionClient(url, '')).read('s');
    const messages = Array.from({ length: 200 }, (_, i) => [
      user(`question ${i}`), ...toolBatch(`call-${i}`, 'read_file', 'x'.repeat(i ? 100 : 70000)), assistant(`done ${i}`),
    ]).flat();
    const now = new Date().toISOString();
    const draft: PersistedSession = {
      version: 1, id: 's', title: 'probe', cwd: root, createdAt: now, updatedAt: now, turnState: 'completed',
      snapshot: { providerId: 'test', protocol: 'openai_responses', model: 'test-model', effort: 'medium', role: 'default',
        messageFormat: 'pi-ai-v1', messages, conversationMessages: [], usageHistory: [], lastUsage: undefined },
    };
    const lease = await store.acquire('s', draft);
    if (!lease) throw new Error('No lease');
    try {
      expect(lease.sparseCheckpoint).toBe(true);
      store.stage(draft);
      await store.flush('s');
      const before = db.sessions.getSessionContents('s');
      const ids = before.messages.map((m) => m.id);
      expect(ids.length).toBe(800);
      const update = { index: 2, toolCallId: 'call-0', parts: [{ partType: 'tool_result', inlinePayload: 'cleared' }] };
      for (const updates of [[update, update], [{ ...update, index: 0 }], [{ ...update, index: 800 }],
        [update, { ...update, index: 6, toolCallId: 'wrong' }]]) {
        await expect(client.checkpoint('s', { leaseId: lease.leaseId, expectedRevision: 1,
          keepMessages: 800, messages: [], toolResultUpdates: updates })).rejects.toThrow();
      }
      expect(trace).toBeTruthy();
      const timing = snapshot().find((entry) => entry.event === 'request-timing' && entry.trace === trace);
      expect(timing).toMatchObject({ status: 422, route: 'v1/sessions/:id/checkpoint' });
      expect(timing).not.toHaveProperty('body');
      expect(db.sessions.getSession('s').contentRevision).toBe(1);
      expect(db.sessions.getSessionContents('s').messages[2]).toEqual(before.messages[2]);
      const cleared = structuredClone(draft);
      const service = new CompactionService();
      cleared.snapshot.messages = (await service.compact({ messages, options: { clearToolResultsOnly: true } })).messages;
      cleared.snapshot.conversationMessages = [
        { role: 'assistant', content: 'done 199' }, { role: 'notice', content: 'done clearing', variant: 'compact' },
      ];
      cleared.snapshot.pluginState = { notes: { compacted: true } };
      store.stage(cleared);
      await store.flushCompaction('s', 'clear');
      const compacted = db.sessions.getSessionContents('s');
      expect(compacted.session.contentRevision).toBe(2);
      expect(compacted.messages.slice(0, 800).map((m) => m.id)).toEqual(ids);
      expect(compacted.messages[2]?.parts[0]?.partType).toBe('tool_result');
      expect(compacted.compactionRuns).toHaveLength(1);
      expect(compacted.compactionRuns[0]).toMatchObject({ deletedMessages: 0, deletedParts: 200,
        metadata: { mode: 'clear', replacedMessages: 200 } });
      // checkpoint 的 compaction 分支现在会立刻做一轮有上限的对象回收（不再等 15 分钟
      // 维护定时器），所以这条 retired 引用已经不在待删队列里、对象也不是 live。
      expect(db.sessions.objectState(before.messages[2]?.parts[0]?.objectHash!)).not.toBe('live');
      expect(db.sessions.listObjectDeleteCandidates().some((r) => r.objectHash === before.messages[2]?.parts[0]?.objectHash)).toBe(false);
      const other = await readBack();
      expect(other?.snapshot.pluginState).toEqual(cleared.snapshot.pluginState);
      expect(other?.snapshot.conversationMessages.at(-1)).toMatchObject({ role: 'notice', content: 'done clearing' });
      expect(other?.snapshot.messages[2]).toMatchObject({ content: [{ type: 'text', text: '[Tool output cleared]' }] });
      // Drain setup work and count only the index jobs caused by the append.
      while (db.drainSearchIndex({ maxJobs: 200, maxBytes: 1024 * 1024 }).hasMore) { /* drain */ }
      cleared.snapshot.messages.push(user('another question'));
      store.stage(cleared);
      await store.flush('s');
      expect(db.sessions.listChanges().at(-1)?.payload).toMatchObject({ keepMessages: 801, messageCount: 802, replacedMessages: 0 });
      expect(db.drainSearchIndex()).toMatchObject({ applied: 1, hasMore: false });
      expect(db.sessions.getSessionContents('s').messages.slice(0, 800).map((m) => m.id)).toEqual(ids);
      for (const mode of ['strong', 'model'] as const) {
        const next = structuredClone(draft);
        next.snapshot.messages = (await service.compact({
          messages: (await readBack())!.snapshot.messages,
          options: mode === 'strong' ? { toolResultsOnly: true } : { summaryInput: 'dialogue', preserveLatestUserMessage: true, force: true },
          summarize: async () => 'Synthetic summary.',
        })).messages;
        store.stage(next);
        await store.flushCompaction('s', mode);
        const actual = (await readBack())!.snapshot.messages;
        expect(actual.length).toBe(next.snapshot.messages.length);
        expect(actual.map((m) => [m.role, m.content])).toEqual(next.snapshot.messages.map((m) => [m.role, m.content]));
      }
      expect(db.sessions.getSessionContents('s').compactionRuns).toHaveLength(3);
      db.sessions.checkpointSession('s', { expectedRevision: 5, leaseId: lease.leaseId, keepMessages: 0,
        messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'external edit' }] }] }, '');
      store.stage(cleared);
      await expect(store.flushCompaction('s', 'clear')).rejects.toThrow();
      expect(db.sessions.getSessionContents('s').messages.at(-1)?.parts[0]?.inlinePayload).toBe('external edit');
    } finally {
      await store.release(lease);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
