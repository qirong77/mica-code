import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VOICE_INPUT_RUNTIME_FILES } from './runtimeSources.js';
import {
  MODEL_DIR_NAME,
  MODEL_MIN_BYTES,
  VOICE_DIR_NAME,
  ensureRuntimeFiles,
  installed,
  modelFilesReady,
  readInstallState,
  resolveVoicePaths,
  stopVoiceService,
  uninstallVoiceInput,
} from './runtime.js';

const homes: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mica-voice-input-'));
  homes.push(home);
  return home;
}

function prepareInstalled(home: string): void {
  const paths = resolveVoicePaths(home);
  mkdirSync(join(paths.venvDir, 'bin'), { recursive: true });
  writeFileSync(paths.python, '');
  mkdirSync(join(paths.venvDir, 'lib', 'python3.12', 'site-packages', 'mlx_audio'), { recursive: true });
  mkdirSync(paths.modelDir, { recursive: true });
  writeFileSync(join(paths.modelDir, 'config.json'), '{}');
  const weights = join(paths.modelDir, 'model.safetensors');
  writeFileSync(weights, '');
  // 稀疏文件：只占元数据，不真的写 1 GB 数据。
  truncateSync(weights, MODEL_MIN_BYTES + 1024);
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('voice-input runtime layout', () => {
  it('keeps venv, model and scripts under $MICA_HOME/voice-input', () => {
    const home = tempHome();
    const paths = resolveVoicePaths(home);
    expect(paths.voiceDir).toBe(join(home, VOICE_DIR_NAME));
    expect(paths.modelDir).toBe(join(home, VOICE_DIR_NAME, 'models', MODEL_DIR_NAME));
    expect(paths.serviceScript).toBe(join(home, VOICE_DIR_NAME, 'service.py'));
    expect(paths.stateFile).toBe(join(home, VOICE_DIR_NAME, 'install-state.json'));
  });

  it('materializes the embedded runtime files and keeps them in sync with the sources', () => {
    const home = tempHome();
    ensureRuntimeFiles(home);
    const paths = resolveVoicePaths(home);
    for (const [relative, content] of Object.entries(VOICE_INPUT_RUNTIME_FILES)) {
      expect(readFileSync(join(paths.voiceDir, relative), 'utf8')).toBe(content);
    }
    // runtimeSources.ts 必须与 plugins/voice-input/runtime/** 同步：
    // 改了源文件就运行 bun run scripts/generate-voice-input-sources.mjs。
    const serviceSource = readFileSync(new URL('./runtime/service.py', import.meta.url), 'utf8');
    expect(VOICE_INPUT_RUNTIME_FILES['service.py']).toBe(serviceSource);
    const installSource = readFileSync(new URL('./runtime/install.sh', import.meta.url), 'utf8');
    expect(VOICE_INPUT_RUNTIME_FILES['install.sh']).toBe(installSource);
    const modelSource = readFileSync(new URL('./runtime/install_model.py', import.meta.url), 'utf8');
    expect(VOICE_INPUT_RUNTIME_FILES['install_model.py']).toBe(modelSource);
  });
});

describe('voice-input install state', () => {
  it('treats incomplete model files as not installed', () => {
    const home = tempHome();
    const paths = resolveVoicePaths(home);
    mkdirSync(paths.modelDir, { recursive: true });
    writeFileSync(join(paths.modelDir, 'config.json'), '{}');
    writeFileSync(join(paths.modelDir, 'model.safetensors'), 'small');
    expect(modelFilesReady(paths.modelDir)).toBe(false);
    expect(installed(home)).toBe(false);
    expect(readInstallState(home)).toMatchObject({ status: 'idle', progress: 0 });
  });

  it('reports running while the installer pid is alive and a failure once it is gone', () => {
    const home = tempHome();
    const paths = resolveVoicePaths(home);
    mkdirSync(paths.voiceDir, { recursive: true });
    writeFileSync(
      paths.stateFile,
      JSON.stringify({ status: 'running', step: 'model', progress: 0.42, pid: process.pid })
    );
    expect(readInstallState(home)).toMatchObject({ status: 'running', step: 'model', progress: 0.42 });

    writeFileSync(
      paths.stateFile,
      JSON.stringify({ status: 'running', step: 'model', progress: 0.42, pid: 99999999 })
    );
    const stale = readInstallState(home);
    expect(stale.status).toBe('failed');
    expect(stale.error).toContain('没有跑完');
  });

  it('reports ready once venv, dependency and weights are all present', () => {
    const home = tempHome();
    prepareInstalled(home);
    expect(installed(home)).toBe(true);
    expect(readInstallState(home)).toMatchObject({ status: 'ready', progress: 1 });
  });
});

describe('voice-input uninstall', () => {
  it('stops the service recorded in service.pid and deletes the whole voice-input directory', async () => {
    const home = tempHome();
    prepareInstalled(home);
    const paths = resolveVoicePaths(home);
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    writeFileSync(paths.servicePid, String(child.pid));

    const result = uninstallVoiceInput(home);
    expect(result).toEqual({ stoppedService: true, removed: true });
    expect(existsSync(paths.voiceDir)).toBe(false);
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    expect(installed(home)).toBe(false);
  });

  it('is a no-op when nothing was downloaded', () => {
    const home = tempHome();
    expect(uninstallVoiceInput(home)).toEqual({ stoppedService: false, removed: false });
    expect(stopVoiceService(resolveVoicePaths(home).servicePid)).toBe(false);
  });
});
