#!/usr/bin/env bun

import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import startConfigWebWorker from './app/configWebWorker.js';
import setupProcessDiagnostics from '@packages/mica-builtin-commands/startup/process-diagnostics.js';
import { VERSION_LABEL } from '@packages/mica-config/brand.js';
import { loadConfigWithSessionServiceFallback } from '@packages/mica-config/configStore.js';
import {
  initializeSessionServiceConfig,
  SESSION_SERVICE_PLUGIN_ID,
  SESSION_SERVICE_RECOVERY,
  sessionServiceFallbackMessage,
} from '@packages/mica-config/sessionServiceConfig.js';
import { CLI_USAGE, parseCliArgs, parsePluginActionValues } from './cli/args.js';
import { VERSION } from './buildMeta.js';

process.env.MICA_CLIENT_VERSION ||= `${VERSION_LABEL}/${VERSION}`;

if (await startConfigWebWorker()) {
  await new Promise(() => undefined);
}

const invocation = parseCliArgs(process.argv.slice(2));
if (invocation.mode === 'error') {
  console.error(invocation.message);
  process.exit(2);
}
if (invocation.mode === 'help') {
  console.log(CLI_USAGE);
  await exitAfterStdoutFlush(0);
}
if (invocation.mode === 'version') {
  console.log(`${VERSION_LABEL} ${VERSION}`);
  await exitAfterStdoutFlush(0);
}

// 本机在场记录只读本机文件：不装载配置、不连 Session Service，云不可用时也照样能用。
if (invocation.mode === 'peers') {
  const { listLocalSessionPresence, listSessionTurnLeases } = await import('@packages/mica-session/index.js');
  const { formatLocalPeers } = await import('./cli/runPeers.js');
  const sessions = listLocalSessionPresence();
  // 在场记录缺标题时（登记在标题生成之前、或旧版本进程）用本地租约行上已保存的标题补齐；
  // 读不到本地库（云模式等）就照记录原样输出，不因此失败。
  try {
    const leaseTitle = new Map(
      listSessionTurnLeases()
        .filter((lease) => lease.title?.trim())
        .map((lease) => [lease.sessionId, lease.title!.trim()] as const),
    );
    for (const session of sessions) {
      if (!session.title?.trim() && leaseTitle.has(session.sessionId)) session.title = leaseTitle.get(session.sessionId);
    }
  } catch {
    // 本地会话库不可用：标题留在记录里有什么显示什么。
  }
  process.stdout.write(`${invocation.json ? JSON.stringify(sessions) : formatLocalPeers(sessions)}\n`);
  await exitAfterStdoutFlush(0);
}

if (invocation.mode === 'exec' && invocation.cwd) {
  const cwd = resolve(invocation.cwd);
  try {
    process.chdir(cwd);
    invocation.cwd = cwd;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ type: 'error', message })}\n`);
    console.error(message);
    await exitAfterStdoutFlush(2);
  }
}

// 配置是账号在 Session Service 里的一份文档，不是本机文件：进任何需要配置的命令之前先装载。
// 启动时远程不可用则本次切到本地 SQLite；警告会明确告诉用户云端会话不会出现。
// The bootstrap plugin's connection test must not depend on the settings service it is testing.
const bootstrapAction = invocation.mode === 'plugin-action' &&
  invocation.pluginId === SESSION_SERVICE_PLUGIN_ID && invocation.action === 'connect';
if (!bootstrapAction) {
  try {
    initializeSessionServiceConfig();
    const loaded = await loadConfigWithSessionServiceFallback();
    if (loaded.fallback) process.stderr.write(`${sessionServiceFallbackMessage(loaded.fallback)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n${SESSION_SERVICE_RECOVERY}\n`);
    process.exit(2);
  }
}

if (invocation.mode === 'models') {
  const { listRuntimeModelIds } = await import('./cli/modelCatalog.js');
  const models = await listRuntimeModelIds();
  if (invocation.json) {
    const { ensureModelRule, getModelRule, getModelEffortOptions, micaConfig, isProviderProtocol } =
      await import('@packages/mica-config/index.js');
    const { default: setupModelEffortContext } =
      await import('@packages/mica-builtin-commands/startup/model-effort-context/index.js');
    const disposeModelEffortContext = setupModelEffortContext();
    try {
      const entries = await Promise.all(
        models.map(async (id) => {
          let efforts: string[] = [];
          let defaultEffort: string | null = null;
          const model = id.split('/').at(-1) ?? id;
          // 档位集合按「模型 + 用户配置的协议」决定：同一个模型挂在两种协议下，能用的档位不同。
          const provider = micaConfig
            .get()
            .providers.filter((item) => id.startsWith(`${item.id}/`))
            .sort((left, right) => right.id.length - left.id.length)[0];
          const protocol = isProviderProtocol(provider?.protocol) ? provider.protocol : undefined;
          try {
            // 档位跟着「谁在服务这个模型」走：带上 provider 才能拿到网关自己声明的档位。
            await ensureModelRule(model, undefined, provider);
            efforts = getModelEffortOptions(model, protocol, provider);
            // 模型自己的默认档位：界面按它收敛显示，跟 host 每轮 normalizeModelEffort 的结果一致。
            if (efforts.length > 0) defaultEffort = getModelRule(model, provider).defaultEffort ?? null;
          } catch {
            // Best-effort: models.dev lookup may be unavailable offline.
          }
          return { id, efforts, defaultEffort };
        }),
      );
      process.stdout.write(`${JSON.stringify(entries)}\n`);
    } finally {
      disposeModelEffortContext();
    }
    await exitAfterStdoutFlush(0);
  }
  if (models.length > 0) process.stdout.write(`${models.join('\n')}\n`);
  await exitAfterStdoutFlush(0);
}

if (invocation.mode === 'exec') {
  const { runExec } = await import('./cli/runExec.js');
  const processDiagnostics = setupProcessDiagnostics({
    reportError: (error: unknown, prefix?: string) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(prefix ? `${prefix}: ${message}` : message);
    },
  });

  const abortController = new AbortController();
  const requestAbort = () => abortController.abort();
  process.once('SIGINT', requestAbort);
  process.once('SIGTERM', requestAbort);
  process.once('SIGHUP', requestAbort);

  try {
    const result = await runExec({
      prompt: invocation.prompt,
      sessionId: invocation.sessionId,
      cwd: invocation.cwd,
      model: invocation.model,
      variant: invocation.variant,
      role: invocation.role,
      maxTurns: invocation.maxTurns,
      thinking: invocation.thinking,
      json: invocation.json,
      noSave: invocation.noSave,
      title: invocation.title,
      thread: invocation.thread,
      tags: invocation.tags,
      mcpConfigPath: invocation.mcpConfigPath,
      strictMcpConfig: invocation.strictMcpConfig,
      mcpInitTimeoutMs: invocation.mcpInitTimeoutMs ?? positiveIntegerEnv('MICA_MCP_INIT_TIMEOUT_MS'),
      signal: abortController.signal,
    });
    if (!invocation.json && result.text) process.stdout.write(`${result.text}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  } finally {
    processDiagnostics.dispose();
  }
  await exitAfterStdoutFlush(process.exitCode ?? 0);
}

if (invocation.mode === 'compact') {
  // Storage selection stays inside SessionController; the command has one
  // implementation for local SQLite and the cloud Session Service.
  const { runCompact } = await import('./cli/runCompact.js');
  const abortController = new AbortController();
  const requestAbort = () => abortController.abort();
  process.once('SIGINT', requestAbort);
  process.once('SIGTERM', requestAbort);
  process.once('SIGHUP', requestAbort);
  let exitCode = 0;
  try {
    const result = await runCompact({
      sessionId: invocation.sessionId,
      cwd: invocation.cwd,
      force: invocation.force,
      pruneOnly: invocation.pruneOnly,
      toolResultsOnly: invocation.toolResultsOnly,
      signal: abortController.signal,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok && result.code !== 'not_needed') exitCode = 1;
    if (!result.ok && result.error) console.error(result.error);
  } catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'error', error: message })}\n`);
    console.error(message);
  }
  await exitAfterStdoutFlush(exitCode);
}

if (invocation.mode === 'commit') {
  // 提交流程属于 commit 插件：这里只装配插件并执行同名命令，内核不知道 git 细节。
  const { runPluginCommand } = await import('./cli/runPluginCommand.js');
  let exitCode = 0;
  try {
    const result = await runPluginCommand({ name: 'commit', cwd: invocation.cwd });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) exitCode = 1;
    if (!result.ok && result.error) console.error(result.error);
  } catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'error', error: message })}\n`);
    console.error(message);
  }
  await exitAfterStdoutFlush(exitCode);
}

if (invocation.mode === 'plugin-action') {
  // 配置页的按钮：插件自己的逻辑，一次性进程里跑，不建会话（同 `mica commit`）。
  const { runPluginAction } = await import('./cli/runPluginAction.js');
  let exitCode = 0;
  try {
    const result = await runPluginAction({
      pluginId: invocation.pluginId,
      action: invocation.action,
      cwd: invocation.cwd,
      values: invocation.valuesFromStdin ? parsePluginActionValues(readFileSync(0, 'utf8')) : invocation.values,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) exitCode = 1;
  } catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'error', error: message })}\n`);
  }
  await exitAfterStdoutFlush(exitCode);
}

if (invocation.mode === 'app-server') {
  const { runAppServer } = await import('./cli/runAppServer.js');
  const { encodeCodexNotification, CODEX_NOTIFICATIONS } = await import('@packages/mica-runtime/index.js');
  const mcpInitTimeoutMs = invocation.mcpInitTimeoutMs ?? positiveIntegerEnv('MICA_MCP_INIT_TIMEOUT_MS');
  try {
    await runAppServer({
      sessionId: invocation.sessionId,
      parentSessionId: invocation.parentSessionId,
      cwd: invocation.cwd,
      model: invocation.model,
      variant: invocation.variant,
      role: invocation.role,
      maxTurns: invocation.maxTurns,
      mcpConfigPath: invocation.mcpConfigPath,
      strictMcpConfig: invocation.strictMcpConfig,
      mcpInitTimeoutMs,
      thinking: invocation.thinking,
      askHost: invocation.askHost,
      sessionMenuHost: invocation.sessionMenuHost,
      title: invocation.title,
      thread: invocation.thread,
      tags: invocation.tags,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Surface startup failures as a Codex v2 `error` notification so
    // app-server clients (mica-code-app) can show the real reason instead of
    // a bare exit code.
    process.stdout.write(
      encodeCodexNotification(CODEX_NOTIFICATIONS.error, {
        error: { message },
        willRetry: false,
        threadId: '',
        turnId: '',
      }),
    );
    console.error(message);
    process.exitCode = 1;
  }
  await exitAfterStdoutFlush(Number(process.exitCode ?? 0));
}

const [{ createApplication }, { reportRuntimeError }] = await Promise.all([
  import('./app/index.js'),
  import('./runtime/uiBridge.js'),
]);
const processDiagnostics = setupProcessDiagnostics({ reportError: reportRuntimeError });

const app = createApplication({ sessionId: invocation.mode === 'interactive' ? invocation.sessionId : undefined });

const SIGNAL_EXIT_FORCE_TIMEOUT_MS = 10_000;
let signalExitStarted = false;
let signalExitTimer: ReturnType<typeof setTimeout> | null = null;
const requestSignalExit = (signal: NodeJS.Signals) => {
  const exitCode = signal === 'SIGTERM' ? 143 : signal === 'SIGHUP' ? 129 : 130;
  if (signalExitStarted) {
    process.exit(exitCode);
  }
  signalExitStarted = true;
  signalExitTimer = setTimeout(() => process.exit(exitCode), SIGNAL_EXIT_FORCE_TIMEOUT_MS);
  signalExitTimer.unref?.();
  void app
    .requestExit(exitCode)
    .catch((error) => {
      reportRuntimeError(error, '退出失败');
      process.exit(exitCode);
    })
    .finally(() => {
      if (signalExitTimer) clearTimeout(signalExitTimer);
      signalExitTimer = null;
    });
};

process.once('SIGINT', requestSignalExit);
process.once('SIGTERM', requestSignalExit);
process.once('SIGHUP', requestSignalExit);

try {
  await app.start();
  await app.waitUntilExit();
  await app.stop();
} finally {
  processDiagnostics.dispose();
}

function positiveIntegerEnv(name: string): number | undefined {
  const parsed = Number(process.env[name]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function exitAfterStdoutFlush(exitCode: number): Promise<never> {
  await new Promise<void>((done) => {
    if (process.stdout.destroyed || !process.stdout.writable) {
      done();
      return;
    }
    const finish = () => {
      process.stdout.off('error', finish);
      done();
    };
    process.stdout.once('error', finish);
    process.stdout.end(finish);
  });
  process.exit(exitCode);
}
