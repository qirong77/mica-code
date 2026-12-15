import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { VOICE_INPUT_RUNTIME_FILES } from './runtimeSources.js';

/**
 * voice-input 的本地运行环境：全部落在 `$MICA_HOME/voice-input/`。
 *
 * ```
 * voice-input/
 *   venv/                 uv 建的 Python 3.12 环境（mlx-audio-plus + huggingface_hub）
 *   models/funasr-nano-2512-8bit/   Fun-ASR-Nano-2512 的 MLX 8-bit 权重（约 1.5 GB）
 *   service.py            本地识别服务（由插件按需拉起，只监听 127.0.0.1）
 *   install_model.py      权重下载器（可续传，写进度）
 *   install.sh            安装脚本：venv → 依赖 → 权重
 *   install-state.json    安装进度 / 结果
 *   install.log           安装日志
 *   service.log           识别服务日志
 * ```
 *
 * 权重与 venv 属于单机运行时资产，不进仓库；插件只把脚本随包带着，必要时物化到磁盘。
 */

export const VOICE_DIR_NAME = 'voice-input';
export const MODEL_DIR_NAME = 'funasr-nano-2512-8bit';
export const MODEL_REPO = 'mlx-community/Fun-ASR-Nano-2512-8bit';
export const MODEL_LABEL = 'Fun-ASR-Nano-2512 (MLX 8-bit)';
/** 8-bit 权重约 1.55 GB；小于 1 GB 说明只下了一半。 */
export const MODEL_MIN_BYTES = 1_000_000_000;
export const VOICE_SERVICE_PORT = 19388;
export const VOICE_SERVICE_HOST = '127.0.0.1';

export type VoicePaths = {
  home: string;
  voiceDir: string;
  venvDir: string;
  python: string;
  modelDir: string;
  serviceScript: string;
  installScript: string;
  installModelScript: string;
  stateFile: string;
  installLog: string;
  serviceLog: string;
  servicePid: string;
};

export function resolveVoicePaths(home: string): VoicePaths {
  const voiceDir = join(home, VOICE_DIR_NAME);
  const venvDir = join(voiceDir, 'venv');
  return {
    home,
    voiceDir,
    venvDir,
    python: join(venvDir, 'bin', 'python'),
    modelDir: join(voiceDir, 'models', MODEL_DIR_NAME),
    serviceScript: join(voiceDir, 'service.py'),
    installScript: join(voiceDir, 'install.sh'),
    installModelScript: join(voiceDir, 'install_model.py'),
    stateFile: join(voiceDir, 'install-state.json'),
    installLog: join(voiceDir, 'install.log'),
    serviceLog: join(voiceDir, 'service.log'),
    servicePid: join(voiceDir, 'service.pid'),
  };
}

/** 把随包脚本写到 `$MICA_HOME/voice-input/`；内容没变就不动文件（保住 mtime 与权限）。 */
export function ensureRuntimeFiles(home: string): void {
  const paths = resolveVoicePaths(home);
  mkdirSync(paths.voiceDir, { recursive: true });
  for (const [relative, content] of Object.entries(VOICE_INPUT_RUNTIME_FILES)) {
    const target = join(paths.voiceDir, relative);
    let current: string | null = null;
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      current = null;
    }
    if (current !== content) writeFileSync(target, content, 'utf8');
    if (relative.endsWith('.sh')) {
      try {
        chmodSync(target, 0o755);
      } catch {
        // 权限改不动也不影响 spawn('/bin/sh', [script]) 的执行方式。
      }
    }
  }
}

function hasMlxAudio(paths: VoicePaths): boolean {
  let entries: string[];
  try {
    entries = readdirSync(join(paths.venvDir, 'lib'));
  } catch {
    return false;
  }
  return entries.some((entry) => existsSync(join(paths.venvDir, 'lib', entry, 'site-packages', 'mlx_audio')));
}

export function modelFilesReady(modelDir: string): boolean {
  try {
    if (!existsSync(join(modelDir, 'config.json'))) return false;
    return statSync(join(modelDir, 'model.safetensors')).size >= MODEL_MIN_BYTES;
  } catch {
    return false;
  }
}

/** venv、依赖与权重都齐了才算装好。 */
export function installed(home: string): boolean {
  const paths = resolveVoicePaths(home);
  return existsSync(paths.python) && hasMlxAudio(paths) && modelFilesReady(paths.modelDir);
}

export type InstallStatus = 'idle' | 'running' | 'ready' | 'failed';

export type InstallState = {
  status: InstallStatus;
  step: string;
  progress: number;
  error?: string;
  updatedAt?: number;
};

type StoredInstallState = {
  status?: unknown;
  step?: unknown;
  progress?: unknown;
  pid?: unknown;
  error?: unknown;
  updatedAt?: unknown;
};

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 按 pid 文件停掉常驻识别服务（卸载模型前先停它）。
 *
 * 先 SIGTERM 等服务自己清 pid 文件并退出；1.5 秒还没退就 SIGKILL。
 * 返回是否真的停掉了一个活着的进程。
 */
export function stopVoiceService(pidFile: string): boolean {
  let pid = 0;
  try {
    pid = Number(readFileSync(pidFile, 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return false;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    sleepSync(50);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 已经退出就无所谓。
  }
  return true;
}

export type UninstallResult = { stoppedService: boolean; removed: boolean };

/**
 * 卸载本地语音资产：停掉常驻服务，删掉整个 `$MICA_HOME/voice-input`（venv + 权重 + 脚本 + 日志）。
 * 以后再点下载会重新装一份。
 */
export function uninstallVoiceInput(home: string): UninstallResult {
  const paths = resolveVoicePaths(home);
  const stoppedService = stopVoiceService(paths.servicePid);
  const existed = existsSync(paths.voiceDir);
  rmSync(paths.voiceDir, { recursive: true, force: true });
  return { stoppedService, removed: existed };
}

function clampedProgress(value: unknown): number {
  const progress = Number(value);
  if (!Number.isFinite(progress)) return 0;
  return Math.min(1, Math.max(0, progress));
}

/** 读安装状态；把「写了一半 / 进程已死」的遗留状态收成可读的结论。 */
export function readInstallState(home: string): InstallState {
  const paths = resolveVoicePaths(home);
  const isInstalled = installed(home);
  let stored: StoredInstallState | null = null;
  try {
    const parsed = JSON.parse(readFileSync(paths.stateFile, 'utf8'));
    stored = parsed && typeof parsed === 'object' ? (parsed as StoredInstallState) : null;
  } catch {
    stored = null;
  }
  const updatedAt = typeof stored?.updatedAt === 'number' ? stored.updatedAt : undefined;
  const step = typeof stored?.step === 'string' ? stored.step : '';
  const error = typeof stored?.error === 'string' && stored.error ? stored.error : undefined;

  if (stored?.status === 'running') {
    const pid = Number(stored.pid);
    if (pidAlive(pid)) {
      return { status: 'running', step, progress: clampedProgress(stored.progress), updatedAt };
    }
    if (isInstalled) return { status: 'ready', step: 'done', progress: 1, updatedAt };
    return {
      status: 'failed',
      step,
      progress: clampedProgress(stored.progress),
      error: error ?? '上次安装没有跑完（可能是下载中断）。再点一次「下载模型」会接着下载。',
      updatedAt,
    };
  }
  if (isInstalled) return { status: 'ready', step: 'done', progress: 1, updatedAt };
  if (stored?.status === 'failed') {
    return {
      status: 'failed',
      step,
      progress: clampedProgress(stored.progress),
      error: error ?? '安装失败，请再试一次。',
      updatedAt,
    };
  }
  return { status: 'idle', step: '', progress: 0, updatedAt };
}

function findOnPath(command: string): string {
  try {
    const found = execFileSync('which', [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return found && existsSync(found) ? found : '';
  } catch {
    return '';
  }
}

/** uv 的位置：环境变量优先，其次常见安装目录，最后查 PATH。 */
export function resolveUv(): string {
  const explicit = process.env.MICA_VOICE_UV?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const candidates = [
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
    join(homedir(), '.local', 'bin', 'uv'),
    join(homedir(), '.cargo', 'bin', 'uv'),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return findOnPath('uv');
}

export type StartInstallResult = { started: boolean; message: string };

/**
 * 开始（或继续）安装：后台起 install.sh，立刻返回，不阻塞调用方。
 * 进度写进 install-state.json，页面轮询 /status 显示。
 */
export function startInstall(home: string): StartInstallResult {
  ensureRuntimeFiles(home);
  const paths = resolveVoicePaths(home);
  if (installed(home)) return { started: false, message: '语音模型已经安装好了，可以直接用。' };
  const state = readInstallState(home);
  if (state.status === 'running') {
    return { started: false, message: '语音模型正在后台下载，进度会显示在麦克风按钮上。' };
  }
  const uv = resolveUv();
  if (!uv) {
    return {
      started: false,
      message: '没找到 uv：先安装 uv（curl -LsSf https://astral.sh/uv/install.sh | sh），再点一次下载。',
    };
  }
  const child = spawn('/bin/sh', [paths.installScript, home, uv], {
    cwd: paths.voiceDir,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      PATH: [
        join(homedir(), '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        process.env.PATH || '',
      ]
        .filter(Boolean)
        .join(':'),
    },
  });
  child.unref();
  const now = Date.now();
  mkdirSync(paths.voiceDir, { recursive: true });
  writeFileSync(
    paths.stateFile,
    JSON.stringify({
      status: 'running',
      step: 'venv',
      progress: 0.01,
      pid: child.pid ?? 0,
      startedAt: now,
      updatedAt: now,
    }),
  );
  return { started: true, message: '已开始下载语音模型（约 1.5 GB），完成后麦克风就能用。' };
}
