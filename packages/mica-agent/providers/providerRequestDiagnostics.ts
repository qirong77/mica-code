import { logger, processIdentity } from '@packages/mica-diagnostics/index.js';

/**
 * 模型请求的诊断日志（scope `agent`）。
 *
 * 重试 notice 只留在会话消息里，本机日志过去没有模型请求这一层：连接在响应头前被掐、
 * 首字前断、流中途断在界面上都是同一句 ECONNRESET，事后无法区分。这里把每次重试和
 * 请求终态写成结构化 JSONL，只带路由与错误摘要，不写请求体、提示词或密钥。
 */
const agentLog = logger('agent');
const MAX_ERROR_CHARS = 300;

export type ProviderRequestLogContext = {
  providerId: string;
  protocol: string;
  model: string;
  /** 实际请求的主机（含端口）；地址无法解析时缺省。 */
  host?: string;
};

export type RequestAttemptSnapshot = {
  attemptStartedAt: number;
  requestStartedAt: number;
  /** 已经收到响应头（无论状态码）。 */
  headersReceived: boolean;
  /** 已经产出正文 / 思考 / 工具调用增量。 */
  streamedOutput: boolean;
  /** fetch 包装层捕获的原始错误：非 2xx 响应或未到响应头的传输失败。 */
  transportError?: unknown;
  /** 当前协议是否走 Mica 注入的 fetch（Google 适配器会拒绝注入）。 */
  transportHooked: boolean;
};

export type RequestFailurePhase =
  | 'idle-timeout'
  | 'http-error'
  | 'mid-stream'
  | 'before-first-byte'
  | 'before-headers'
  | 'unknown';

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error ?? '未知错误');
}

function errorNameOf(error: unknown): string | undefined {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
  return typeof name === 'string' && name ? name.slice(0, 60) : undefined;
}

function errorStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code ? code.slice(0, 60) : undefined;
}

export function providerRequestHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    return url.host || undefined;
  } catch {
    return undefined;
  }
}

/** 失败发生在请求的哪一层；顺序本身就是判定优先级。 */
export function classifyRequestFailurePhase(error: unknown, snapshot: RequestAttemptSnapshot): RequestFailurePhase {
  if (errorNameOf(error) === 'TimeoutError' || /^No stream data from provider/i.test(errorMessageOf(error)))
    return 'idle-timeout';
  if (errorStatusOf(error) !== undefined || errorStatusOf(snapshot.transportError) !== undefined) return 'http-error';
  if (snapshot.streamedOutput) return 'mid-stream';
  if (snapshot.headersReceived) return 'before-first-byte';
  if (snapshot.transportError !== undefined || snapshot.transportHooked) return 'before-headers';
  return 'unknown';
}

export function providerRequestFailureFields(error: unknown, snapshot: RequestAttemptSnapshot): Record<string, unknown> {
  const transportError = snapshot.transportError;
  const name = errorNameOf(error) ?? (transportError !== undefined ? errorNameOf(transportError) : undefined);
  const status = errorStatusOf(error) ?? errorStatusOf(transportError);
  const code = errorCodeOf(error) ?? errorCodeOf(transportError);
  return {
    phase: classifyRequestFailurePhase(error, snapshot),
    ...(name ? { name } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(code ? { code } : {}),
    error: errorMessageOf(error).slice(0, MAX_ERROR_CHARS),
  };
}

/** 一次模型请求失败、即将按退避重试。 */
export function logProviderRequestRetry(
  context: ProviderRequestLogContext,
  info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    error: unknown;
    snapshot: RequestAttemptSnapshot;
  },
): void {
  try {
    const now = Date.now();
    agentLog.warn('request-retry', {
      ...processIdentity(),
      ...context,
      attempt: info.attempt,
      maxRetries: info.maxRetries,
      delayMs: info.delayMs,
      attemptMs: Math.max(0, now - info.snapshot.attemptStartedAt),
      requestMs: Math.max(0, now - info.snapshot.requestStartedAt),
      ...providerRequestFailureFields(info.error, info.snapshot),
    });
  } catch {
    /* 诊断不能打断推理。 */
  }
}

/** 经过至少一次重试后请求成功。 */
export function logProviderRetryRecovered(
  context: ProviderRequestLogContext,
  info: { retries: number; durationMs: number },
): void {
  try {
    agentLog.info('request-retry-recovered', {
      ...processIdentity(),
      ...context,
      retries: info.retries,
      durationMs: info.durationMs,
    });
  } catch {
    /* 诊断不能打断推理。 */
  }
}

/** 模型请求最终失败（重试耗尽或不可重试）。 */
export function logProviderRequestFailed(
  context: ProviderRequestLogContext,
  info: {
    error: unknown;
    retries: number;
    durationMs: number;
    snapshot: RequestAttemptSnapshot;
  },
): void {
  try {
    agentLog.warn('request-failed', {
      ...processIdentity(),
      ...context,
      retries: info.retries,
      durationMs: info.durationMs,
      ...providerRequestFailureFields(info.error, info.snapshot),
    });
  } catch {
    /* 诊断不能打断推理。 */
  }
}
