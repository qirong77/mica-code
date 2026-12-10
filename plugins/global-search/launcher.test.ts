import { test } from 'vitest';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import createLauncher from './launcher.js';

async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mica-open-中文 空格-'));
  t.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function file(root: string, relative: string) {
  const target = path.join(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, '');
  return target;
}

function settings(root: string) {
  return { searchDirectories: root, maxDepth: '6' };
}

function context(initialSettings: any) {
  let value: any = { recent: [] };
  let version = 0;
  return {
    settings: { get: () => initialSettings },
    readData: async () => ({ value: structuredClone(value), version }),
    writeData: async (next: any, options: any) => {
      if (options?.expectedVersion !== version) return { ok: false, conflict: true };
      value = structuredClone(next);
      version += 1;
      return { ok: true };
    },
  };
}

test('search returns matches and no editor hand-off', async (t) => {
  const root = await fixture(t);
  await file(root, 'notes.md');
  const launcher = createLauncher(context(settings(root)));
  t.onTestFinished(() => launcher.dispose());

  const result = (await launcher.request('search', { query: 'notes' })) as any;
  assert.deepEqual(
    result.items.map((item: any) => item.name),
    ['notes.md'],
  );
  assert.equal('editor' in result, false);
  await assert.rejects(launcher.request('openEditor', { path: root }), /Unknown Global Search action/);
});

test('search rejects a non-string query', async (t) => {
  const root = await fixture(t);
  const launcher = createLauncher(context(settings(root)));
  t.onTestFinished(() => launcher.dispose());

  await assert.rejects(launcher.request('search', { query: 1 } as any), /search\.query must be a string/);
});

test('remember keeps the newest path first and de-duplicates', async (t) => {
  const root = await fixture(t);
  const first = await file(root, 'a.ts');
  const second = await file(root, 'b.ts');
  const ctx = context(settings(root));
  const launcher = createLauncher(ctx);
  t.onTestFinished(() => launcher.dispose());

  assert.deepEqual(await launcher.request('remember', { path: first }), { ok: true });
  await launcher.request('remember', { path: second });
  await launcher.request('remember', { path: first });

  const snapshot = await ctx.readData();
  assert.deepEqual(snapshot.value.recent, [first, second]);
});

test('remember refuses paths outside the configured roots', async (t) => {
  const root = await fixture(t);
  const outside = await file(path.join(root, '..'), `outside-${path.basename(root)}.md`);
  t.onTestFinished(() => fs.rm(outside, { force: true }));
  const launcher = createLauncher(context(settings(root)));
  t.onTestFinished(() => launcher.dispose());

  await assert.rejects(
    launcher.request('remember', { path: outside }),
    /只能记住当前搜索目录内存在的文件或文件夹/,
  );
  await assert.rejects(
    launcher.request('remember', { path: path.join(root, 'missing.md') }),
    /只能记住当前搜索目录内存在的文件或文件夹/,
  );
});
