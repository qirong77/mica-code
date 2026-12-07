import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SshHost } from './Hosts.js';
import { readPassword } from './Secrets.js';

/** 仅用于用户从 SSH 面板发起的连接测试。 */
export type RemoteContext = {
  dataDir: string;
  connectTimeoutSeconds: number;
  sshBinary: string;
  sshKeygenBinary: string;
};

export function createRemoteContext({ dataDir }: { dataDir: string }): RemoteContext {
  return { dataDir, connectTimeoutSeconds: 10, sshBinary: 'ssh', sshKeygenBinary: 'ssh-keygen' };
}

const KNOWN_HOSTS_FILE = 'known_hosts';

export function knownHostsPath(dataDir: string): string {
  return join(dataDir, KNOWN_HOSTS_FILE);
}

function ensureKnownHosts(dataDir: string): string {
  const file = knownHostsPath(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch {
    // 已存在就是目标状态
  }
  return file;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

type AskpassHandle = { dir: string; path: string } | null;

/**
 * 口令认证的临时 askpass：目录 0700、脚本 0700、口令单独一个 0600 文件。
 *
 * 为什么不把口令拼进脚本正文：口令里可能有引号、`$`、反引号，拼错了表现为「认证失败」，
 * 而不是「脚本写错了」——那种 bug 查起来很贵。分成两个文件，脚本只 `cat`。
 */
export function createAskpass(password: string): AskpassHandle {
  const dir = mkdtempSync(join(tmpdir(), 'mica-ssh-ak-'));
  const passwordFile = join(dir, 'pw');
  const scriptPath = join(dir, 'askpass.sh');
  writeFileSync(passwordFile, password, { encoding: 'utf8', mode: 0o600 });
  writeFileSync(scriptPath, `#!/bin/sh\ncat "${passwordFile}"\n`, { encoding: 'utf8', mode: 0o700 });
  chmodSync(scriptPath, 0o700);
  return { dir, path: scriptPath };
}

export function disposeAskpass(handle: AskpassHandle): void {
  if (!handle) return;
  try {
    rmSync(handle.dir, { recursive: true, force: true });
  } catch {
    // 删不掉也不该让调用失败；目录在 tmp 下、权限 0700。
  }
}

export function buildSshArgs(
  ctx: RemoteContext,
  host: SshHost,
): string[] {
  const knownHosts = knownHostsPath(ctx.dataDir);
  const args = [
    '-o',
    `ConnectTimeout=${ctx.connectTimeoutSeconds}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
    '-o',
    'LogLevel=ERROR',
    '-o',
    `UserKnownHostsFile=${knownHosts}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'HashKnownHosts=no',
    '-o',
    'UpdateHostKeys=no',
    // 首次连接（还没有指纹）接受并记录，之后一律严格校验：指纹变了就拒绝连接，
    // 而不是在「安全」和「能用」之间悄悄选一个。
    '-o',
    `StrictHostKeyChecking=${host.fingerprint ? 'yes' : 'accept-new'}`,
    '-o',
    'NumberOfPasswordPrompts=1',
    '-p',
    String(host.port),
  ];
  args.push('-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ClearAllForwardings=yes');
  if (host.auth === 'password') {
    args.push(
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=yes',
    );
  } else if (host.auth === 'key') {
    args.push('-o', 'PreferredAuthentications=publickey', '-o', 'IdentitiesOnly=yes', '-i', expandHome(host.keyPath ?? ''));
  }
  args.push(`${host.user}@${host.host}`);
  return args;
}

function targetOf(host: SshHost): string {
  return `${host.user}@${host.host}:${host.port}`;
}

function explainSshFailure(host: SshHost, output: string): string | null {
  const haystack = output.toLowerCase();
  if (haystack.includes('remote host identification has changed')) {
    return `主机密钥已变（${targetOf(host)}）。可能是重装了系统或换了机器——确认无误后在 SSH 面板里重新信任这台主机。`;
  }
  if (haystack.includes('permission denied')) {
    return host.auth === 'password'
      ? `认证失败（${targetOf(host)}）：口令不对或服务器不接受口令登录。到 SSH 面板重新填一次口令。`
      : `认证失败（${targetOf(host)}）：检查私钥、用户名与服务器是否接受公钥登录。`;
  }
  if (haystack.includes('host key verification failed')) {
    return `${targetOf(host)} 的主机密钥不在信任列表里；在 SSH 面板点一次「测试连接」完成首次信任。`;
  }
  if (haystack.includes('could not resolve hostname')) return `域名解析失败：${host.host}`;
  if (haystack.includes('connection refused')) return `${targetOf(host)} 拒绝连接：端口不对或 sshd 没在跑。`;
  if (haystack.includes('timed out') || haystack.includes('operation timed out')) {
    return `连接 ${targetOf(host)} 超时：网络不通，或安全组没放行。`;
  }
  if (haystack.includes('no route to host')) return `到 ${targetOf(host)} 没有路由。`;
  return null;
}

/**
 * 读回当前连接用的主机密钥指纹，用来钉住这台机器。
 *
 * 用 `ssh-keygen -lf known_hosts` 一次列出全部条目再按目标筛：`-F` 对 `[host]:port`
 * 这种写法的匹配规则和这里要的不完全一致，而清单里最多几十台机器，全量列出很便宜。
 */
export function readHostFingerprint(ctx: RemoteContext, host: SshHost): string | null {
  const file = knownHostsPath(ctx.dataDir);
  const entry = host.port === 22 ? host.host : `[${host.host}]:${host.port}`;
  try {
    // 空文件（还没信任过任何机器）与不存在一样：ssh-keygen 会对它抱怨
    // 「is not a public key file」，那条 stderr 会混进调用日志里当故障看。
    if (!statSync(file).size) return null;
  } catch {
    return null;
  }
  try {
    const output = execFileSync(ctx.sshKeygenBinary, ['-lf', file], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    for (const line of output.split('\n')) {
      // 格式：`<bits> SHA256:xxx <host> (<TYPE>)`。按主机列比对，避免 `1.2.3.4` 命中
      // `11.2.3.4` 这种前缀相同的另一台机器。
      const columns = line.trim().split(/\s+/);
      if (columns.length < 3 || columns[columns.length - 2] !== entry) continue;
      const match = /(SHA256:[A-Za-z0-9+/=]+)/.exec(line);
      if (match) return match[1];
    }
    return null;
  } catch {
    return null;
  }
}
/** 固定的连接探测，不接受调用方传入远端命令。 */
export async function testConnection(
  ctx: RemoteContext,
  host: SshHost,
): Promise<{ ok: boolean; message: string; fingerprint: string | null }> {
  const password = host.auth === 'password' ? readPassword(host.id, ctx.dataDir) : null;
  if (host.auth === 'password' && !password) {
    return { ok: false, message: `没有 ${host.id} 的口令，请在 SSH 面板填写`, fingerprint: null };
  }
  ensureKnownHosts(ctx.dataDir);
  const askpass = password ? createAskpass(password) : null;
  try {
    return await new Promise((resolve) => {
      execFile(ctx.sshBinary, [...buildSshArgs(ctx, host), 'true'], {
        timeout: 25_000,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        env: { ...process.env, ...(askpass ? { SSH_ASKPASS: askpass.path, SSH_ASKPASS_REQUIRE: 'force' } : {}) },
      }, (error, _stdout, stderr) => {
        if (error) {
          const message = explainSshFailure(host, stderr) ?? (error.killed ? '连接测试超时' : `SSH 连接失败（${error.code ?? '未知错误'}）`);
          resolve({ ok: false, message, fingerprint: null });
          return;
        }
        resolve({ ok: true, message: 'SSH 认证成功', fingerprint: readHostFingerprint(ctx, host) });
      }).stdin?.end();
    });
  } finally {
    disposeAskpass(askpass);
  }
}
