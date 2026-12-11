#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const host = process.env.MICA_DEPLOY_HOST || 'root@123.56.109.230';
const skipTests = process.argv.includes('--skip-tests');
const keepArchive = process.argv.includes('--keep-archive');

function run(command, args, options = {}) {
  process.stderr.write(`$ ${[command, ...args].join(' ')}\n`);
  return execFileSync(command, args, {
    cwd: root,
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
    ...options,
  });
}

function ssh(script, capture = true, timeout = 30_000) {
  return spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, script], {
    cwd: root,
    encoding: 'utf8',
    timeout,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function must(result, label) {
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
    throw new Error(`${label} failed${detail ? `: ${detail.slice(-4000)}` : ''}`);
  }
  return result.stdout || '';
}

const timeout = setTimeout(() => {
  console.error('Deployment client timed out after 120 seconds; the detached remote coordinator may still be running.');
  process.exit(124);
}, 120_000);
timeout.unref();

if (!skipTests) {
  run('bun', ['run', 'typecheck']);
  run('bun', ['test', 'apps/session-service']);
}
run('bash', ['-n', 'scripts/session-service-deploy-remote.sh']);
run('bash', ['-n', 'scripts/session-service-launch.sh']);

const head = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
const dirty = execFileSync('git', ['status', '--porcelain', '--', 'apps/session-service'], {
  cwd: root,
  encoding: 'utf8',
}).trim()
  ? '-dirty'
  : '';
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const release = `${stamp}-${head}${dirty}`.toLowerCase();
const version = `latest-${head}${dirty}-${stamp}`;
const temp = mkdtempSync(join(tmpdir(), 'mica-session-deploy-'));
const archive = join(temp, 'release.tgz');
const remoteArchive = `/tmp/mica-session-release-${release}.tgz`;
const remoteScript = `/tmp/mica-session-deploy-${release}.sh`;
const status = `/opt/mica-session-service/deployments/${release}.json`;
const unit = `mica-session-deploy-${release.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

try {
  run('tar', [
    '-czf',
    archive,
    '--exclude=node_modules',
    '--exclude=.DS_Store',
    'apps/session-service',
  ]);
  const size = statSync(archive).size;
  if (size <= 0 || size > 32 * 1024 * 1024) throw new Error(`Unexpected release archive size: ${size}`);

  must(ssh(`mkdir -p /opt/mica-session-service/deployments/logs /opt/mica-session-service/releases`), 'prepare remote directories');
  run('scp', ['-q', archive, `${host}:${remoteArchive}`]);
  run('scp', ['-q', 'scripts/session-service-deploy-remote.sh', `${host}:${remoteScript}`]);
  run('scp', ['-q', 'scripts/mica-session-service.service', `${host}:/tmp/mica-session-service.unit`]);
  run('scp', ['-q', 'scripts/session-service-launch.sh', `${host}:/tmp/mica-session-service-launch`]);

  const launch = [
    'systemd-run',
    `--unit=${unit}`,
    '--collect',
    '--property=Type=oneshot',
    '--property=TimeoutStartSec=180',
    '--property=Nice=10',
    '--property=IOSchedulingClass=best-effort',
    '--property=IOSchedulingPriority=7',
    '--working-directory=/',
    '/bin/bash',
    remoteScript,
    remoteArchive,
    version,
    release,
  ].map((value) => `'${String(value).replaceAll("'", "'\\''")}'`).join(' ');
  must(ssh(launch), 'start detached deployment coordinator');

  const deadline = Date.now() + 110_000;
  let document;
  while (Date.now() < deadline) {
    const probe = ssh(
      `if [ -f '${status}' ]; then cat '${status}'; elif ! systemctl is-active --quiet '${unit}'; then echo '__UNIT_STOPPED__'; fi`,
      true,
      10_000,
    );
    if (probe.status === 0 && probe.stdout.trim() && probe.stdout.trim() !== '__UNIT_STOPPED__') {
      try {
        document = JSON.parse(probe.stdout);
      } catch {}
      if (document?.phase === 'deployed' || document?.phase === 'failed' || document?.phase === 'rollback') {
        break;
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 750));
  }

  if (!document) {
    const logs = ssh(`journalctl -u '${unit}' -n 160 --no-pager -o cat`, true, 15_000);
    throw new Error(`Remote deployment status was not produced.\n${logs.stdout || logs.stderr || ''}`);
  }
  if (document.phase !== 'deployed' || document.result !== 'succeeded') {
    const logs = ssh(`journalctl -u '${unit}' -n 160 --no-pager -o cat`, true, 15_000);
    throw new Error(
      `Deployment ${document.result} during ${document.phase}: ${document.detail || 'unknown error'}\n` +
        `${logs.stdout || logs.stderr || ''}`,
    );
  }
  process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  must(ssh(`rm -f '${remoteScript}'`), 'remove remote deploy script');
} finally {
  clearTimeout(timeout);
  if (!keepArchive) rmSync(temp, { recursive: true, force: true });
  else process.stderr.write(`Deployment archive kept at ${archive}\n`);
}
