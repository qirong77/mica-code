import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  micaWireJsonResponse,
  readMicaWireRequestJson,
} from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';
import { resetThreadsTransport, setThreadsTransport, ThreadServiceError } from './cloudClient.js';
import { CloudThreadRepository, readFilesPath } from './repository.js';
import { recentHandoff, searchRecords } from './handoff.js';
import * as store from './store.js';

type Doc = { version: 1; files: Record<string, string> };
type Row = { document: Doc; revision: number; updatedAt: number };

function service() {
  const rows = new Map<string, Row>();
  const validators: (string | null)[] = [];
  let delayList: Promise<void> | undefined;
  let failNext: { status: number; code?: string } | null = null;
  let beforePut: (() => void) | undefined;
  const transport = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = init.method ?? 'GET';
    const path = url.pathname.slice(url.pathname.indexOf('/v1/threads') + '/v1/threads'.length);
    const isList = method === 'GET' && (path === '' || path === '/');
    const validator = new Headers(init.headers).get('if-none-match');
    if (isList) validators.push(validator);
    if (failNext) {
      const failure = failNext;
      failNext = null;
      return micaWireJsonResponse(
        { ok: false, error: { code: failure.code ?? 'unavailable', message: 'service failure' } },
        { status: failure.status },
      );
    }
    if (isList) {
      const threads = [...rows.entries()].map(([id, row]) => ({ id, ...row }));
      const etag = `"${createHash('sha256').update(JSON.stringify(threads)).digest('hex')}"`;
      const response = validator === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : micaWireJsonResponse({ ok: true, data: { threads } }, { headers: { etag } });
      const delay = delayList;
      delayList = undefined;
      if (delay) await delay;
      return response;
    }
    const id = decodeURIComponent(path.replace(/^\//, ''));
    if (method === 'GET') {
      const row = rows.get(id);
      if (!row) return micaWireJsonResponse({ ok: false, error: { code: 'not_found' } }, { status: 404 });
      return micaWireJsonResponse({ ok: true, data: { thread: { id, ...row } } });
    }
    if (method === 'PUT') {
      const body = await readMicaWireRequestJson<{ document: Doc; expectedRevision?: number }>(
        new Request(url, init),
      );
      const hook = beforePut;
      beforePut = undefined;
      hook?.();
      const current = rows.get(id);
      const revision = current?.revision ?? 0;
      if (body.expectedRevision !== undefined && body.expectedRevision !== revision) {
        return micaWireJsonResponse(
          { ok: false, error: { code: 'revision_conflict', message: `thread revision is ${revision}`, details: { revision } } },
          { status: 409 },
        );
      }
      const next: Row = { document: body.document, revision: revision + 1, updatedAt: Date.now() };
      rows.set(id, next);
      return micaWireJsonResponse({ ok: true, data: { id, ...next } });
    }
    return micaWireJsonResponse({ ok: false, error: { code: 'invalid_request' } }, { status: 422 });
  };
  setThreadsTransport(transport);
  return {
    rows,
    validators,
    delayNextList(until: Promise<void>) {
      delayList = until;
    },
    failNextResponse(status: number, code?: string) {
      failNext = { status, code };
    },
    onNextPut(fn: () => void) {
      beforePut = fn;
    },
  };
}

const THREAD_ID = 'cloud-data-perf';
const THREAD_NAME = '云服务端数据性能优化';

function filesFor(id = THREAD_ID, name = THREAD_NAME, updatedAt = '2026-12-18T09:56:00.000Z') {
  return {
    'thread.md': `# ${name}\n\n## 目标\n优化性能\n\n## 最近记录\n`,
    'meta.json': `${JSON.stringify(
      { version: 1, id, name, createdAt: '2026-12-18T09:25:00.000Z', updatedAt, recordCount: 0 },
      null,
      2,
    )}\n`,
  };
}

function seed(rows: Map<string, Row>, id = THREAD_ID, name = THREAD_NAME, updatedAt?: string) {
  rows.set(id, { document: { version: 1, files: filesFor(id, name, updatedAt) }, revision: 1, updatedAt: 1 });
}

const envs: (string | undefined)[] = [];
function useCloudEnv() {
  envs.push(process.env.MICA_SESSION_SERVICE_URL, process.env.MICA_SESSION_SERVICE_TOKEN);
  process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:1';
  delete process.env.MICA_SESSION_SERVICE_TOKEN;
  return new CloudThreadRepository();
}

afterEach(() => {
  vi.restoreAllMocks();
  resetThreadsTransport();
  const token = envs.pop();
  const url = envs.pop();
  if (url === undefined) delete process.env.MICA_SESSION_SERVICE_URL;
  else process.env.MICA_SESSION_SERVICE_URL = url;
  if (token === undefined) delete process.env.MICA_SESSION_SERVICE_TOKEN;
  else process.env.MICA_SESSION_SERVICE_TOKEN = token;
});

describe('cloud thread repository', () => {
  it('coalesces list reads and parses once per snapshot, revalidating on every later read', async () => {
    const svc = service();
    seed(svc.rows);
    const parse = vi.spyOn(store, 'threadFromFiles');
    const repo = useCloudEnv();
    const [first, concurrent] = await Promise.all([repo.list(), new CloudThreadRepository().list()]);
    expect(svc.validators).toEqual([null]);
    expect(first[0]!.name).toBe(THREAD_NAME);
    first[0]!.meta.name = 'caller edit';
    expect(concurrent[0]!.meta.name).toBe(THREAD_NAME);
    expect((await repo.list())[0]!.meta.name).toBe(THREAD_NAME);
    expect(svc.validators).toEqual([null, expect.any(String)]);
    expect(parse).toHaveBeenCalledTimes(1);

    seed(svc.rows, THREAD_ID, '外部更新');
    expect((await repo.list())[0]!.name).toBe('外部更新');
    expect(svc.validators[2]).toBe(svc.validators[1]);
    expect(parse).toHaveBeenCalledTimes(2);
    svc.rows.clear();
    expect(await repo.list()).toEqual([]);
    expect(svc.validators[3]).not.toBe(svc.validators[2]);
    expect(await repo.list()).toEqual([]);
    expect(svc.validators[4]).toBeTruthy();
  });

  it('invalidates on CAS writes and a late pre-write response cannot replace the new snapshot', async () => {
    const svc = service();
    const repo = useCloudEnv();
    const created = await repo.create('# demo\n');
    expect((await repo.list())[0]!.id).toBe(created.id);
    expect(svc.validators).toEqual([null, null]);

    const gate = Promise.withResolvers<void>();
    seed(svc.rows, 'demo', '另一台机器');
    svc.delayNextList(gate.promise);
    const late = repo.list();
    await repo.appendRecord('demo', { summary: '本地写入', done: 'done' });
    const fresh = await new CloudThreadRepository().list();
    expect(fresh[0]!.meta.recordCount).toBe(1);
    expect(svc.validators).toEqual([null, null, expect.any(String), null]);
    await repo.list();
    gate.resolve();
    expect((await late)[0]!.meta.recordCount).toBe(0);
    expect((await repo.list())[0]!.meta.recordCount).toBe(1);
    expect(svc.validators[5]).toBe(svc.validators[4]);
  });

  it('shares failures without serving stale data or caching errors, then retries', async () => {
    const svc = service();
    seed(svc.rows);
    const repo = useCloudEnv();
    await repo.list();
    svc.failNextResponse(503);
    const attempts = await Promise.allSettled([repo.list(), repo.list()]);
    for (const attempt of attempts) expect(attempt).toMatchObject({ status: 'rejected', reason: { status: 503 } });
    expect(svc.validators).toHaveLength(2);
    expect((await repo.list())[0]!.id).toBe(THREAD_ID);
    expect(svc.validators).toHaveLength(3);
  });

  it('rejects unverified 304 and malformed lists; untagged responses stay unconditional', async () => {
    const repo = useCloudEnv();
    const validators: (string | null)[] = [];
    const empty = { ok: true, data: { threads: [] } };
    const replies = [
      new Response(null, { status: 304 }),
      micaWireJsonResponse({ ok: true, data: { threads: [null] } }, { headers: { etag: '"bad"' } }),
      micaWireJsonResponse(empty, { headers: { etag: '"valid"' } }),
      new Response(null, { status: 304, headers: { etag: '"different"' } }),
      micaWireJsonResponse(empty),
      micaWireJsonResponse(empty),
    ];
    setThreadsTransport(async (_, init) => {
      validators.push(new Headers(init.headers).get('if-none-match'));
      return replies.shift()!;
    });
    await expect(repo.list()).rejects.toMatchObject({ status: 304 });
    await expect(repo.list()).rejects.toThrow(ThreadServiceError);
    await repo.list();
    await expect(repo.list()).rejects.toMatchObject({ status: 304 });
    await repo.list();
    await repo.list();
    expect(validators).toEqual([null, null, null, '"valid"', null, null]);
  });

  it('isolates both in-flight requests and validators by service URL and bearer identity', async () => {
    const repo = useCloudEnv();
    const validators: (string | null)[] = [];
    setThreadsTransport(async (url, init) => {
      const headers = new Headers(init.headers);
      validators.push(headers.get('if-none-match'));
      if (headers.has('if-none-match')) return new Response(null, { status: 304 });
      const name = `${url.port}:${headers.get('authorization')}`;
      const document = { version: 1, files: filesFor(THREAD_ID, name) };
      const threads = [{ id: THREAD_ID, revision: 1, updatedAt: 1, document }];
      return micaWireJsonResponse({ ok: true, data: { threads } }, { headers: { etag: '"same"' } });
    });
    process.env.MICA_SESSION_SERVICE_TOKEN = 'a';
    const first = repo.list();
    process.env.MICA_SESSION_SERVICE_TOKEN = 'b';
    const second = repo.list();
    process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:2';
    const third = repo.list();
    expect((await Promise.all([first, second, third])).map((list) => list[0]!.name)).toEqual([
      '1:Bearer a', '1:Bearer b', '2:Bearer b',
    ]);
    process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:1';
    expect((await repo.list())[0]!.name).toBe('1:Bearer b');
    expect(validators).toEqual([null, null, null, '"same"']);
  });

  it('lists and loads thread documents from the service, newest first', async () => {
    const svc = service();
    seed(svc.rows, 'a', '旧一点', '2026-12-17T00:00:00.000Z');
    seed(svc.rows, THREAD_ID, THREAD_NAME, '2026-12-18T09:56:00.000Z');
    const repo = useCloudEnv();
    expect(repo.kind).toBe('cloud');
    const threads = await repo.list();
    expect(threads.map((thread) => thread.id)).toEqual([THREAD_ID, 'a']);
    expect(threads[0]!.name).toBe(THREAD_NAME);
    expect((await repo.load(THREAD_ID))?.recent).toEqual([]);
    expect(await repo.load('missing')).toBeUndefined();
  });

  it('appends a record: writes records/<name>.md, refreshes thread.md index and meta with CAS', async () => {
    const svc = service();
    seed(svc.rows);
    const repo = useCloudEnv();
    const result = await repo.appendRecord(
      THREAD_ID,
      { summary: '验证云端写记录', done: '改了虚拟列表', evidence: '24ms → 11ms', leftovers: 'resize 失效' },
      { now: new Date(2026, 11, 19, 9, 15), sessionId: '20261219T011500Z-abc123' },
    );
    expect(result.file).toBe('records/2026-12-19-0915-abc123.md');
    const row = svc.rows.get(THREAD_ID)!;
    expect(row.revision).toBe(2);
    expect(row.document.files[result.file]).toContain('## 做了什么\n改了虚拟列表');
    expect(row.document.files['thread.md']).toContain(`[${result.file}](${result.file}) — 验证云端写记录`);
    const meta = JSON.parse(row.document.files['meta.json']!);
    expect(meta.recordCount).toBe(1);
    expect(meta.updatedAt).toBe(new Date(2026, 11, 19, 9, 15).toISOString());
    const thread = await repo.load(THREAD_ID);
    expect(thread?.recent[0]).toMatchObject({ file: result.file, summary: '验证云端写记录' });
    expect(recentHandoff(thread!)).toMatchObject({ evidence: '24ms → 11ms', leftovers: 'resize 失效' });
    expect(searchRecords(thread!, 'RESIZE')).toContain(result.file);
    expect(thread!.records.read('thread.md')).toBeUndefined();
  });

  it('retries on 409 revision_conflict and keeps the concurrent writer’s change', async () => {
    const svc = service();
    seed(svc.rows);
    const repo = useCloudEnv();
    // 第一次 PUT 之前，模拟另一个会话刚写了一条记录（revision 1 → 2）。
    svc.onNextPut(() => {
      const row = svc.rows.get(THREAD_ID)!;
      const other = 'records/2026-12-18-1756-eqjqrh.md';
      const threadMd = `${row.document.files['thread.md']!}- 2026-12-18 17:56 · [${other}](${other}) — 别的会话写的\n`;
      svc.rows.set(THREAD_ID, {
        document: {
          version: 1,
          files: {
            ...row.document.files,
            [other]: '# 2026-12-18 17:56\n\n## 做了什么\n别的会话\n',
            'thread.md': threadMd,
            'meta.json': row.document.files['meta.json']!.replace('"recordCount": 0', '"recordCount": 1'),
          },
        },
        revision: 2,
        updatedAt: 2,
      });
    });
    const result = await repo.appendRecord(THREAD_ID, { summary: '冲突后重试', done: '写入成功' }, {
      now: new Date(2026, 11, 19, 9, 15),
      sessionId: '20261219T011500Z-abc123',
    });
    const row = svc.rows.get(THREAD_ID)!;
    expect(row.revision).toBe(3);
    expect(Object.keys(row.document.files)).toContain('records/2026-12-18-1756-eqjqrh.md');
    expect(Object.keys(row.document.files)).toContain(result.file);
    const thread = store.threadFromFiles(THREAD_ID, row.document.files)!;
    expect(thread.recent.map((entry) => entry.summary)).toEqual(['冲突后重试', '别的会话写的']);
    expect(JSON.parse(row.document.files['meta.json']!).recordCount).toBe(2);
  });

  it('reads files and lists directories from the document, rejecting traversal', async () => {
    const svc = service();
    seed(svc.rows);
    svc.rows.get(THREAD_ID)!.document.files['records/2026-12-18-1756-eqjqrh.md'] = '# 2026-12-18 17:56\n';
    const repo = useCloudEnv();
    expect(await repo.readPath(THREAD_ID, '')).toContain('# 云服务端数据性能优化');
    expect(await repo.readPath(THREAD_ID, 'records')).toContain('2026-12-18-1756-eqjqrh.md');
    expect(await repo.readPath(THREAD_ID, '../meta.json')).toContain('路径越界');
    expect(await repo.readPath(THREAD_ID, 'missing.md')).toContain('找不到文件');
    expect(await repo.readPath('missing', '')).toContain('Thread 不存在或文件损坏：missing');
  });

  it('surfaces service failures without silently flipping back to local files', async () => {
    const svc = service();
    seed(svc.rows);
    const repo = useCloudEnv();
    svc.failNextResponse(503, 'unavailable');
    await expect(repo.list()).rejects.toThrow(ThreadServiceError);
    svc.failNextResponse(503, 'unavailable');
    expect(await repo.readPath(THREAD_ID, '')).toContain('读取 Thread 失败');
    svc.failNextResponse(503, 'unavailable');
    await expect(repo.appendRecord(THREAD_ID, { summary: 'x', done: 'y' })).rejects.toThrow(ThreadServiceError);
  });

  it('creates a new thread document at revision 1 and suffixes duplicate ids', async () => {
    const svc = service();
    const repo = useCloudEnv();
    const created = await repo.create('# desk-perf\n\n## 目标\n让列表更顺\n');
    expect(created.id).toBe('desk-perf');
    expect(created.name).toBe('desk-perf');
    const row = svc.rows.get('desk-perf')!;
    expect(row.revision).toBe(1);
    expect(row.document.files['thread.md']).toContain('让列表更顺');
    expect(JSON.parse(row.document.files['meta.json']!)).toMatchObject({ version: 1, id: 'desk-perf', recordCount: 0 });
    const second = await repo.create('# desk-perf\n');
    expect(second.id).toBe('desk-perf-2');
    await expect(repo.create('没有标题')).rejects.toThrow('第一行须为 `# 名称`');
  });

  it('readFilesPath matches local path semantics for a files map', () => {
    const files = { 'thread.md': '# t', 'docs/notes.md': 'n', 'records/a.md': 'a', 'records/b.md': 'b' };
    expect(readFilesPath('id', files, '')).toBe('# t');
    expect(readFilesPath('id', files, 'records')).toBe('a.md\nb.md');
    expect(readFilesPath('id', files, 'docs/notes.md')).toBe('n');
    expect(readFilesPath('id', files, 'x')).toContain('找不到文件');
    expect(readFilesPath('id', files, 'records/../../secret')).toContain('路径越界');
  });
});
