#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const extra = process.argv.slice(2);

function pruneTestTemp() {
  spawnSync(process.execPath, [join(root, 'scripts', 'prune-test-temp.mjs')], { stdio: 'inherit' });
}

function runVitest(args) {
  const result = spawnSync(process.execPath, [vitest, 'run', ...args], { stdio: 'inherit', cwd: root });
  return result.status ?? 1;
}

function runSessionServiceTests(args = ['apps/session-service']) {
  const result = spawnSync('bun', ['test', ...args], { stdio: 'inherit', cwd: root });
  return result.status ?? 1;
}

pruneTestTemp();

// Session Service 直接使用 bun:sqlite，测试必须跑在 Bun 运行时。
if (extra.length > 0) {
  process.exit(extra.some((arg) => arg.includes('apps/session-service')) ? runSessionServiceTests(extra) : runVitest(extra));
}

// 两个 project 串行：process project 里是真实子进程、PTY 与 TUI，和 unit 的
// worker 抢 CPU 时，对时序敏感的用例（turn lease）会偶发失败。
// unit 先跑，它失败时就不再花时间启动进程级 E2E。
let code = runVitest(['--project', 'unit']);
if (code === 0) code = runVitest(['--project', 'process']);
if (code === 0) code = runSessionServiceTests();
process.exit(code);
