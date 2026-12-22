import { resolve } from 'node:path';
import setupModelEffortContext from '@packages/mica-builtin-commands/startup/model-effort-context/index.js';
import { micaConfig } from '@packages/mica-config/index.js';
import { micaMcp } from '@packages/mica-mcp/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import { createStdoutCodexExecWriter, type CodexExecEventWriter } from '@packages/mica-runtime/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import { terminateCurrentBackgroundTasks } from '@packages/mica-tools/index.js';
import { AgentAbortError, AgentRuntime } from '../agent/AgentRuntime.js';
import type { AgentRuntimeConfigOverride } from '../agent/AgentRuntimeConfig.js';
import { SubagentTaskManager } from '../agents/SubagentTaskManager.js';
import { attachCodexExecProjector, type CodexExecProjector } from '../runtime/CodexExecProjector.js';
import { HeadlessTurnExecutor, REMOTE_TURN_MESSAGE } from '../runtime/HeadlessTurnExecutor.js';
import { SessionController } from '../session/SessionController.js';
import { createHeadlessPluginHost, startAsSubmit } from '../headless/HeadlessPluginHost.js';
import { resolveRuntimeConfigOverride } from './modelCatalog.js';
import { startDiagnostics } from '../diagnostics/index.js';
import { applySessionLaunchTags } from '../session/sessionLaunchMetadata.js';

export type HeadlessExecOptions = {
  prompt: string;
  sessionId?: string;
  cwd?: string;
  model?: string;
  variant?: string;
  role?: string;
  maxTurns?: number;
  thinking?: boolean;
  json?: boolean;
  noSave?: boolean;
  /** 手动会话标题；与 `--no-save` 互斥。 */
  title?: string;
  /** 启动时绑定的 Thread 名称或 id。 */
  thread?: string;
  /** 启动时给会话打的内置标签（名称或 id）。 */
  tags?: string[];
  mcpConfigPath?: string;
  strictMcpConfig?: boolean;
  mcpInitTimeoutMs?: number;
  writer?: CodexExecEventWriter;
  signal?: AbortSignal;
};

export type HeadlessExecResult = {
  status: 'completed' | 'aborted' | 'error';
  sessionId: string;
  text: string;
  error?: string;
  exitCode: number;
};

export async function runExec(options: HeadlessExecOptions): Promise<HeadlessExecResult> {
  const json = options.json === true;
  const writer = options.writer ?? (json ? createStdoutCodexExecWriter() : { write() {} });
  const prompt = options.prompt.trim();
  let agent: AgentRuntime | null = null;
  let sessionController: SessionController | null = null;
  let subagentTasks: SubagentTaskManager | null = null;
  let projector: CodexExecProjector | null = null;
  let host: ReturnType<typeof createHeadlessPluginHost> | null = null;
  let executor: HeadlessTurnExecutor | null = null;
  let sessionId = '';
  let mcpStarted = false;
  let status: 'completed' | 'aborted' | 'error' = 'completed';
  let text = '';
  let errorMessage: string | undefined;
  const disposeModelEffortContext = setupModelEffortContext();
  // 一次性命令默认只留 warn 以上、不采样内存：每次调用都建一个文件并不划算，
  // 但失败原因必须留得下（终端里的 stderr 关了窗口就没了）。
  const diagnostics = startDiagnostics({ host: 'exec', memory: false });

  const onAbort = () => executor?.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfAborted(options.signal);
    if (!prompt) throw new Error('Headless exec requires a non-empty prompt');
    if (options.noSave && (options.title || options.thread || options.tags?.length)) {
      throw new Error('--no-save 不能与 --title / --thread / --tag 同时使用：会话元数据需要持久化');
    }
    if (options.cwd) process.chdir(resolve(options.cwd));

    // --variant 是命令行里显式写的参数，打错要报错（strict）；但校验前必须先加载模型
    // 元数据 —— 档位来自 models.dev，磁盘缓存是异步读的，先校验会把「缓存里有、随包
    // 种子里没有」的模型误判成没有档位。
    const requestedModel =
      resolveRuntimeConfigOverride(micaConfig.get(), options.model).model ?? micaConfig.get().model;
    await ensureHeadlessModelRule(requestedModel ?? '', options.signal);
    const runtimeOverride = resolveRuntimeConfigOverride(micaConfig.get(), options.model, options.variant, {
      effortPolicy: 'strict',
    });
    const initialModel = runtimeOverride.model ?? micaConfig.get().model;
    await ensureHeadlessModelRule(initialModel, options.signal);
    micaConfig.resetSessionModelDefaults();
    throwIfAborted(options.signal);

    const hooks = new micaPlugin.HookRegistry();
    agent = new AgentRuntime(runtimeOverride, hooks);
    sessionController = new SessionController({
      agent,
      // AgentRuntime.loadSnapshot restores the provider/model from the session
      // itself; headless sessions do not need to update the shared runtime config.
      config: { apply() {} },
      ui: {
        restore() {
          // Headless mode has no interactive UI to restore.
        },
      },
    });
    subagentTasks = new SubagentTaskManager();

    if (options.sessionId) {
      const resumed = await sessionController.resumeAsync(options.sessionId);
      if (!resumed.ok) {
        errorMessage = resumed.message;
        console.error(`No conversation found with session ID: ${options.sessionId}`);
        writer.write({ type: 'error', message: resumed.message });
        return resultFor('error', options.sessionId, '', resumed.message);
      }
      await ensureHeadlessModelRule(runtimeOverride.model ?? agent.config.model, options.signal);
      if (hasRuntimeOverride(runtimeOverride)) {
        agent.configureForRun(runtimeOverride, true);
      } else {
        agent.configureForRun(
          {
            providerId: agent.config.provider.id,
            model: agent.config.model,
            effort: agent.config.effort,
          },
          true,
        );
      }
    }
    if (options.role) {
      // 与 app-server 同一策略：角色文件缺失只降级成 warning，不终止这次运行。
      // 一次 `mica exec --role 打错字` 不该比模型请求失败还严重。
      try {
        agent.setRole(options.role);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Role "${options.role}" could not be applied: ${detail}. Continuing with the current role.`);
      }
    }
    throwIfAborted(options.signal);

    sessionId = sessionController.getCurrentSessionId();
    projector = attachCodexExecProjector(agent, writer, sessionId, { thinking: options.thinking === true });

    executor = new HeadlessTurnExecutor({
      agent,
      sessionController,
      subagentTasks,
      maxTurns: options.maxTurns,
      save: options.noSave !== true,
      onEvent: (event) => {
        if (event.type === 'turn:retrying') {
          console.error(
            `[mica] turn will retry (${event.attempt}/${event.maxAttempts}) in ${Math.ceil(event.delayMs / 1000)}s: ${
              event.error ?? 'unknown error'
            }`,
          );
        }
        if (event.type === 'turn:finish') {
          status = event.status;
          if (event.error) errorMessage = event.error;
        }
      },
    });
    host = createHeadlessPluginHost({
      runtimeOverride,
      hooks,
      agent,
      sessionController,
      subagentTasks,
      oneShot: true,
      isBusy: () => executor!.isBusy,
      submit: (inputText, submitOptions) =>
        startAsSubmit((input, gate) => executor!.start(input, gate), inputText, submitOptions),
    });
    executor.attachPluginLayer({
      hooks: host.hooks,
      host,
      queue: host.queue,
      getConversationMessages: host.getConversationMessages,
      notices: host.notices,
    });
    await host.emitRuntimeStart();
    throwIfAborted(options.signal);
    // 启动元数据：标题是会话核心字段，Thread 由插件在 session:launch 钩子里认领，
    // 标签写到内置标签文档。标题/绑定经 writeCurrentAsync 落盘：云端先取租约并对齐
    // 最新快照，否则后面的 refresh 会把刚改的内存状态盖回去。
    if (options.title || options.thread) {
      await sessionController.writeCurrentAsync(async () => {
        if (options.thread) await host!.applySessionLaunch({ thread: options.thread });
        if (options.title) sessionController!.renameCurrent(options.title, { source: 'manual' });
        sessionController!.saveCurrent({ allowEmpty: true });
      });
    }
    if (options.tags?.length) {
      await applySessionLaunchTags({ sessionId, tags: options.tags });
    }

    mcpStarted = true;
    await micaMcp.init({
      ...(options.mcpConfigPath ? { configPath: resolve(options.mcpConfigPath) } : {}),
      strict: options.strictMcpConfig === true,
      initTimeoutMs: options.mcpInitTimeoutMs,
      parallel: true,
      signal: options.signal,
    });
    throwIfAborted(options.signal);

    try {
      const started = await executor.start(micaRuntime.createRuntimeInput(prompt, 'ui'));
      if (started === 'busy-remote') throw new Error(REMOTE_TURN_MESSAGE);
      if (started === 'rejected') throw new Error('The turn was rejected (queue full or blocked)');
      await waitForIdle(executor);
      // Final turn:before after the queue empties: plugins that register
      // turn:before work also get a chance to run for one-shot hosts whose
      // last turn never emitted a turn:after (e.g. an aborted run).
      if (host.hooks) {
        await host.hooks.emit('turn:before', {
          runtime: host,
          owner: agent,
          input: micaRuntime.createRuntimeInput(prompt, 'ui'),
          content: undefined,
        });
      }
      text = projector.completeText(projector.getText());
      if (status === 'completed') {
        writer.write({ type: 'turn.completed', usage: projector.getUsage() });
      } else if (status === 'aborted') {
        writer.write({ type: 'error', message: 'Turn interrupted by user' });
      } else if (status === 'error' && errorMessage) {
        console.error(errorMessage);
        writer.write({ type: 'error', message: errorMessage });
      }
    } catch (error) {
      text = projector.getText();
      if (error instanceof AgentAbortError || options.signal?.aborted) {
        status = 'aborted';
        writer.write({ type: 'error', message: 'Turn interrupted by user' });
      } else {
        status = 'error';
        errorMessage = error instanceof Error ? error.message : String(error);
        console.error(errorMessage);
        writer.write({ type: 'error', message: errorMessage });
      }
    }

    return resultFor(status, sessionId, text, errorMessage);
  } catch (error) {
    status = options.signal?.aborted ? 'aborted' : 'error';
    errorMessage = error instanceof Error ? error.message : String(error);
    if (status === 'error') {
      console.error(errorMessage);
      writer.write({ type: 'error', message: errorMessage });
    }
    return resultFor(status, sessionId || options.sessionId || '', text, errorMessage);
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    // 成功走 info（默认级别是 warn，不建文件）；失败必须留一条 error，否则 doc 里
    // 承诺的「真出错时留得下原因」在一次性命令上是空的。
    if (status === 'error') {
      diagnostics.log.error('exec.finished', { status, session: sessionId || undefined, error: errorMessage });
    } else {
      diagnostics.log.info('exec.finished', { status, session: sessionId || undefined });
    }
    diagnostics.stop(`exec ${status}`);
    projector?.dispose();
    await cleanup('stop subagents', () => subagentTasks?.stop());
    await Promise.all([
      cleanup('stop background tools', () =>
        terminateCurrentBackgroundTasks({ signal: 'SIGTERM', forceAfterMs: 1500 }),
      ),
      ...(mcpStarted ? [cleanup('shut down MCP', () => micaMcp.shutdown(), 5000)] : []),
    ]);
    if (host) {
      await host.emitRuntimeStop();
      await host.dispose();
    }
    disposeModelEffortContext();
  }
}

function waitForIdle(executor: HeadlessTurnExecutor): Promise<void> {
  if (!executor.isBusy) return Promise.resolve();
  return new Promise<void>((resolveIdle) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (!executor.isBusy) {
        clearInterval(timer);
        resolveIdle();
      } else if (Date.now() - startedAt > 30 * 60 * 1000) {
        clearInterval(timer);
        resolveIdle();
      }
    }, 100);
  });
}

function resultFor(
  status: HeadlessExecResult['status'],
  sessionId: string,
  text: string,
  errorMessage?: string,
): HeadlessExecResult {
  return {
    status,
    sessionId,
    text,
    ...(errorMessage ? { error: errorMessage } : {}),
    exitCode: exitCodeForStatus(status),
  };
}

function exitCodeForStatus(status: 'completed' | 'aborted' | 'error'): number {
  switch (status) {
    case 'completed':
      return 0;
    case 'aborted':
      return 130;
    case 'error':
      return 1;
  }
}

async function cleanup(label: string, task: () => Promise<unknown> | void, timeoutMs = 3000): Promise<void> {
  try {
    await Promise.race([
      Promise.resolve(task()),
      new Promise((resolveTimeout) => setTimeout(resolveTimeout, timeoutMs)),
    ]);
  } catch (error) {
    console.error(`[headless exec] ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AgentAbortError();
}

async function ensureHeadlessModelRule(model: string, signal?: AbortSignal): Promise<void> {
  try {
    await micaConfig.ensureModelRule(model, signal, micaConfig.providerForModel(model));
  } catch (error) {
    // Headless mode must not pollute protocol stdout: log to stderr and fall
    // back to the generic model rule.
    console.error(`Model metadata unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function hasRuntimeOverride(override: AgentRuntimeConfigOverride): boolean {
  return override.providerId !== undefined || override.model !== undefined || override.effort !== undefined;
}
