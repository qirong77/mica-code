import { closeSync, existsSync, openSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  PluginApiError,
  pluginApiPath,
  type PluginApiContext,
  type PluginApiEndpoint,
  type PluginApiHandler,
  type PluginApiRequest,
  type PluginApiResponse,
} from '@packages/mica-plugin/index.js';
import {
  MODEL_LABEL,
  MODEL_REPO,
  VOICE_SERVICE_HOST,
  VOICE_SERVICE_PORT,
  ensureRuntimeFiles,
  installed,
  readInstallState,
  resolveVoicePaths,
  startInstall,
} from './runtime.js';

/**
 * voice-input 的机读接口：应用现有端口上的 `/plugin/voice-input/api`。
 *
 * 页面里的麦克风控件和任何 HTTP 客户端都走这一份：
 * - `GET  /status`     安装状态 + 识别服务是否常驻；
 * - `POST /install`    在后台开始下载模型（不阻塞，进度看 /status）；
 * - `POST /warm`       预拉识别服务（开始录音时顺手调一次，模型加载与说话并行）；
 * - `POST /transcribe` 上传 16 kHz 单声道 wav（base64），返回转写文字。
 *
 * 识别服务是一个本机常驻的 Python 进程（`service.py`，只监听 127.0.0.1），
 * 第一次需要时由这里拉起、保持温热；插件停用或宿主退出时收掉。
 */

const HEALTH_TIMEOUT_MS = 600;
const START_TIMEOUT_MS = 15_000;
const TRANSCRIBE_TIMEOUT_MS = 20_000;
/** 插件接口的请求体上限是 8 MiB（base64 后约 6 MiB wav ≈ 3 分钟 16k 单声道）。 */
const MAX_AUDIO_BASE64_CHARS = 7 * 1024 * 1024;
const MAX_PROMPT_CHARS = 1000;
const LANGUAGES = ['auto', 'zh', 'en', 'ja', 'ko', 'yue'] as const;

function serviceUrl(path: string): string {
  return `http://${VOICE_SERVICE_HOST}:${VOICE_SERVICE_PORT}${path}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error('voice-input request aborted');
}

async function probeHealth(timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
  try {
    const response = await fetch(serviceUrl('/health'), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const payload = (await response.json()) as { ready?: boolean };
    return payload?.ready === true;
  } catch {
    return false;
  }
}

type ServiceRuntime = {
  child: ChildProcess | null;
  starting: Promise<void> | null;
};

function spawnService(home: string): ChildProcess | null {
  const paths = resolveVoicePaths(home);
  if (!existsSync(paths.python) || !existsSync(paths.serviceScript)) return null;
  let logFd: number | null = null;
  try {
    logFd = openSync(paths.serviceLog, 'a');
  } catch {
    logFd = null;
  }
  const child = spawn(
    paths.python,
    [
      paths.serviceScript,
      '--model',
      paths.modelDir,
      '--host',
      VOICE_SERVICE_HOST,
      '--port',
      String(VOICE_SERVICE_PORT),
      '--parent-pid',
      String(process.pid),
      '--pid-file',
      paths.servicePid,
    ],
    {
      cwd: paths.voiceDir,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    }
  );
  if (logFd !== null) {
    try {
      closeSync(logFd);
    } catch {
      // 子进程已经继承了同一个描述符，关不关父进程这份不影响它写日志。
    }
  }
  child.on('error', () => {});
  child.on('exit', () => {
    if (runtime.child === child) runtime.child = null;
  });
  // 不因为子进程把宿主的事件循环钉住；父进程退出后服务自己看 --parent-pid 收尾。
  child.unref();
  runtime.child = child;
  return child;
}

const runtime: ServiceRuntime = { child: null, starting: null };

function notInstalledError(): PluginApiError {
  return new PluginApiError(
    503,
    'not_installed',
    '本地语音模型还没安装：点输入框的麦克风按钮下载，或到 设置 → 插件 → Voice Input 点「安装 / 修复语音模型」。'
  );
}

function runtimeMissingError(): PluginApiError {
  return new PluginApiError(
    503,
    'runtime_missing',
    '本地语音运行环境不完整：到 设置 → 插件 → Voice Input 点「安装 / 修复语音模型」修复。'
  );
}

async function ensureServiceOnce(home: string, waitMs: number): Promise<void> {
  if (await probeHealth()) return;
  if (!installed(home)) throw notInstalledError();
  if (!runtime.child || runtime.child.exitCode !== null) {
    const child = spawnService(home);
    if (!child) throw runtimeMissingError();
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await probeHealth(Math.min(HEALTH_TIMEOUT_MS, 400))) return;
    if (!runtime.child || runtime.child.exitCode !== null) break;
    await sleep(200);
  }
  throw new PluginApiError(
    503,
    'service_starting',
    '本地语音服务正在启动（首次要加载模型），请等几秒再点一次。'
  );
}

function ensureService(home: string, waitMs = START_TIMEOUT_MS): Promise<void> {
  if (!runtime.starting) {
    runtime.starting = ensureServiceOnce(home, waitMs).finally(() => {
      runtime.starting = null;
    });
  }
  return runtime.starting;
}

/** 预拉服务：不等待模型加载完，录音期间它自己就绪。 */
async function warmService(home: string): Promise<boolean> {
  if (!installed(home)) return false;
  if (await probeHealth(400)) return true;
  if (!runtime.child || runtime.child.exitCode !== null) spawnService(home);
  return true;
}

async function statusBody(home: string) {
  const isInstalled = installed(home);
  const running = await probeHealth(400);
  return {
    installed: isInstalled,
    install: readInstallState(home),
    service: running ? 'running' : 'stopped',
    model: MODEL_LABEL,
    modelRepo: MODEL_REPO,
  };
}

function requireObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PluginApiError(400, 'invalid_request', '这个端点要一个 JSON 对象请求体（Content-Type: application/json）。');
  }
  return body as Record<string, unknown>;
}

function readLanguage(requested: unknown, fallback: string): string {
  const value = typeof requested === 'string' ? requested.trim() : '';
  if ((LANGUAGES as readonly string[]).includes(value)) return value;
  if ((LANGUAGES as readonly string[]).includes(fallback)) return fallback;
  return 'auto';
}

async function handleTranscribe(context: PluginApiContext, request: PluginApiRequest) {
  const home = context.configDir;
  throwIfAborted(request.signal);
  const body = requireObject(request.body);
  const audio = typeof body.audio === 'string' ? body.audio.trim() : '';
  if (!audio) {
    throw new PluginApiError(400, 'invalid_request', '缺少 audio（base64 编码的 16 kHz 单声道 wav）。');
  }
  if (audio.length > MAX_AUDIO_BASE64_CHARS) {
    throw new PluginApiError(413, 'audio_too_large', '录音太长了：一次最多约一分钟，请分几次录。');
  }
  if (!/^[A-Za-z0-9+/]+=*$/.test(audio)) {
    throw new PluginApiError(400, 'invalid_request', 'audio 不是合法的 base64。');
  }
  const settings = context.settings.get();
  const language = readLanguage(body.language, String(settings.language ?? 'auto'));
  const promptValue = typeof body.initialPrompt === 'string' ? body.initialPrompt : String(settings.initialPrompt ?? '');
  const initialPrompt = promptValue.trim().slice(0, MAX_PROMPT_CHARS);

  await ensureService(home);
  throwIfAborted(request.signal);

  let response: Response;
  try {
    response = await fetch(serviceUrl('/transcribe'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        audio,
        language,
        ...(initialPrompt ? { initial_prompt: initialPrompt } : {}),
      }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (request.signal.aborted) throw error;
    throw new PluginApiError(502, 'service_failed', '本地语音服务没有响应，请稍后重试。');
  }
  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; text?: unknown; language?: unknown; duration?: unknown; elapsed_ms?: unknown; error?: unknown }
    | null;
  if (!response.ok || payload?.ok !== true) {
    const message = typeof payload?.error === 'string' && payload.error ? payload.error : '语音识别失败，请再试一次。';
    throw new PluginApiError(response.status === 400 ? 400 : 502, 'transcription_failed', message);
  }
  return {
    text: String(payload.text ?? '').trim(),
    language: typeof payload.language === 'string' ? payload.language : language,
    duration: Number(payload.duration) || 0,
    elapsedMs: Number(payload.elapsed_ms) || 0,
  };
}

const DESCRIPTION =
  '本地语音识别（Fun-ASR-Nano-2512 MLX 8-bit，音频不出本机）：把 16 kHz 单声道 wav 转成文字。输入框里的麦克风按钮走的就是这份接口。';

const GUIDE = [
  '1. 先 GET /status：installed=false 时先 POST /install（后台下载约 1.5 GB），轮询 /status 看 install.status。',
  '2. POST /transcribe 的 audio 是 base64 编码的 16 kHz 单声道 16-bit PCM wav；一次录音不超过约 60 秒。',
  '3. language 默认取插件设置（auto / zh / en / ja），也可以按请求传；initialPrompt 传项目名、术语等专有名词能减少同音字。',
  '4. 503 not_installed / runtime_missing 要先安装；503 service_starting 是模型在加载，等几秒再试。',
].join('\n');

const ENDPOINTS: readonly PluginApiEndpoint[] = [
  {
    method: 'GET',
    path: '/status',
    summary: '安装状态（installed / install 进度）、识别服务是否常驻、当前模型。',
    returns: '{ installed, install: { status, step, progress, error? }, service: "running"|"stopped", model, modelRepo }',
    example: `curl -s "$MICA_DESKTOP_ORIGIN${pluginApiPath('voice-input', '/status')}"`,
  },
  {
    method: 'POST',
    path: '/install',
    summary: '在后台开始安装 / 修复本地语音环境（venv + 依赖 + 模型权重），立刻返回。',
    returns: '{ started, message }',
    example: `curl -s -X POST "$MICA_DESKTOP_ORIGIN${pluginApiPath('voice-input', '/install')}" -H 'content-type: application/json' -d '{}'`,
  },
  {
    method: 'POST',
    path: '/warm',
    summary: '预拉本地识别服务（不等待模型加载完）；开始录音前顺手调用可让识别更快。',
    returns: '{ warming: true }',
    example: `curl -s -X POST "$MICA_DESKTOP_ORIGIN${pluginApiPath('voice-input', '/warm')}" -H 'content-type: application/json' -d '{}'`,
  },
  {
    method: 'POST',
    path: '/transcribe',
    summary: '把一段 16 kHz 单声道 wav（base64）转成文字。',
    params: [
      { name: 'audio', in: 'body', type: 'string', required: true, description: 'base64 编码的 16 kHz 单声道 16-bit PCM wav' },
      { name: 'language', in: 'body', type: 'string', description: 'auto / zh / en / ja / ko / yue，缺省取插件设置' },
      { name: 'initialPrompt', in: 'body', type: 'string', description: '可选：专有名词提示，减少同音字' },
    ],
    returns: '{ text, language, duration, elapsedMs }',
    example: `curl -s -X POST "$MICA_DESKTOP_ORIGIN${pluginApiPath('voice-input', '/transcribe')}" -H 'content-type: application/json' -d '{"audio":"<base64 wav>"}'`,
  },
];

/** 随包 api.ts 的入口：`default createApi(context)` 返回处理函数。 */
export default function createApi(context: PluginApiContext): PluginApiHandler {
  ensureRuntimeFiles(context.configDir);
  return {
    description: DESCRIPTION,
    guide: GUIDE,
    endpoints: ENDPOINTS,
    async handle(request: PluginApiRequest): Promise<PluginApiResponse> {
      const path = request.path.join('/');
      if (request.method === 'GET' && path === 'status') {
        return { body: await statusBody(context.configDir) };
      }
      if (request.method === 'POST' && path === 'install') {
        return { body: startInstall(context.configDir) };
      }
      if (request.method === 'POST' && path === 'warm') {
        const warming = await warmService(context.configDir);
        if (!warming) throw notInstalledError();
        return { body: { warming: true } };
      }
      if (request.method === 'POST' && path === 'transcribe') {
        return { body: await handleTranscribe(context, request) };
      }
      throw new PluginApiError(404, 'not_found', `没有这个端点：${request.method} ${path || '/'}`);
    },
    dispose(): void {
      const child = runtime.child;
      runtime.child = null;
      if (!child || child.exitCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程已经不在就没什么可收的。
      }
    },
  };
}
