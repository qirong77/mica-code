import { MicaTool } from '@packages/mica-tools/index.js';
import { micaFetch } from '@packages/mica-common/networkProxy.js';
import type { ToolExecuteCallbacks, ToolResult } from '@packages/mica-tools/index.js';
import {
  buildControlDocs,
  buildControlRequest,
  controlRequestTimeout,
  OWNER_HEADER,
  type ControlDocsPayload,
  type ControlEndpoint,
} from './actions.js';

type ControlCatalog = {
  byId: Map<string, ControlEndpoint>;
  docs: ReturnType<typeof buildControlDocs>;
};

/** 服务不可达 / 5xx：只有这类失败才进插件运行健康；参数写错是模型输入问题。 */
class ControlServiceError extends Error {}

export type ControlToolOptions = {
  /** 工具名（snake_case）；它会出现在会话工具列表里。 */
  name: string;
  /** 展示名，写进文档的 title 与日志。 */
  title: string;
  description: string;
  /** 服务根地址（含 `/remote/...` 前缀，末尾斜杠会被去掉）。 */
  baseUrl: string;
  /** 文档端点相对服务根的路径（`/browser/docs`、`/docs`）。 */
  docsPath: string;
  /** 注入的会话归属；`requireOwner` 为真时缺失会直接报错。 */
  owner?: string;
  ownerHeader?: string;
  requireOwner?: boolean;
  /** 错误提示里对服务的称呼。 */
  label?: string;
  /** 图片动作：这些 action 默认带 `raw=true`，响应是 image/* 时转成图片块。 */
  imageActions?: string[];
  /** 健康上报：失败与恢复各调用一次。 */
  onFailure?: (message: string) => void;
  onSuccess?: () => void;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

function abortSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * 受控浏览器 / 终端的单工具门面：一个工具承载整份动作目录。
 *
 * - 不带 `action`：返回服务端文档压成的动作清单（参数、必填、返回形状）；
 * - 带 `action + params`：按文档映射成一次 HTTP 请求，返回服务端原始结果；
 * - 图片动作返回模型可见的图片块，不再让模型读 base64。
 */
export class ControlTool extends MicaTool {
  private readonly options: ControlToolOptions;
  private catalogPromise: Promise<ControlCatalog> | null = null;

  constructor(options: ControlToolOptions) {
    super(
      options.name,
      options.description,
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description:
              '要执行的操作 id（取自返回的 actions[].action）。省略时返回全部操作的动作与参数说明。',
          },
          params: {
            type: 'object',
            description: '该操作的参数，键名与文档里的 params[].name 一致。',
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      },
      { readOnly: false },
    );
    this.options = {
      ...options,
      baseUrl: String(options.baseUrl || '').trim().replace(/\/+$/, ''),
      ownerHeader: options.ownerHeader || OWNER_HEADER,
    };
  }

  onToolUseDisplayText(input: Record<string, unknown>): string {
    const action = typeof input.action === 'string' ? input.action.trim() : '';
    return action ? `${this.options.title}：${action}` : `读取 ${this.options.title} 动作清单`;
  }

  async execute(input: Record<string, unknown>, callbacks?: ToolExecuteCallbacks): Promise<ToolResult> {
    try {
      const result = await this.run(input, callbacks);
      this.options.onSuccess?.();
      return result;
    } catch (error) {
      if (error instanceof ControlServiceError) this.options.onFailure?.(errorMessage(error));
      throw error;
    }
  }

  private async run(input: Record<string, unknown>, callbacks?: ToolExecuteCallbacks): Promise<ToolResult> {
    callbacks?.signal?.throwIfAborted();
    if (!this.options.baseUrl) throw new Error(`${this.options.title}服务地址为空`);

    const action = typeof input.action === 'string' ? input.action.trim() : '';
    if (action && this.options.requireOwner && !this.options.owner) {
      throw new Error(`缺少会话归属，无法调用${this.options.title}`);
    }
    const catalog = await this.catalog(callbacks?.signal);
    if (!action) return JSON.stringify(catalog.docs, null, 2);

    const endpoint = catalog.byId.get(action);
    if (!endpoint) {
      throw new Error(
        `未知操作 ${action}；可用操作：${[...catalog.byId.keys()].join('、')}。不带 action 调用可看完整文档。`,
      );
    }
    const rawParams =
      input.params && typeof input.params === 'object' && !Array.isArray(input.params)
        ? (input.params as Record<string, unknown>)
        : {};
    const params = { ...rawParams };
    if (
      this.options.imageActions?.includes(action) &&
      params.raw === undefined &&
      endpoint.params?.some((param) => param.name === 'raw')
    ) {
      params.raw = true;
    }

    const request = buildControlRequest(endpoint, params, {
      owner: this.options.owner,
      ownerHeader: this.options.ownerHeader,
    });
    const timeoutMs = controlRequestTimeout(endpoint, params);
    const response = await micaFetch(`${this.options.baseUrl}${request.path}`, {
      method: request.method,
      headers: {
        ...request.headers,
        ...(request.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      signal: abortSignal(callbacks?.signal, timeoutMs),
    }).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new ControlServiceError(errorMessage(error));
    });

    const contentType = String(response.headers.get('content-type') || '');
    if (contentType.startsWith('image/')) {
      const buffer = Buffer.from(await response.arrayBuffer());
      const mediaType = contentType.split(';')[0].trim();
      const type = mediaType === 'image/jpeg' || mediaType === 'image/gif' || mediaType === 'image/webp'
        ? mediaType
        : 'image/png';
      return [
        { type: 'text', text: `${this.options.title} ${action}：${buffer.length} 字节 ${type}` },
        {
          type: 'image',
          source: { type: 'base64', media_type: type, data: buffer.toString('base64') },
        },
      ];
    }

    const text = await response.text();
    let value: unknown = text;
    if (contentType.includes('application/json') || /^\s*[\[{]/.test(text)) {
      try {
        value = text ? JSON.parse(text) : null;
      } catch {
        value = text;
      }
    }
    const failure =
      value && typeof value === 'object' && 'error' in value
        ? String((value as { error?: unknown }).error || '')
        : '';
    if (!response.ok || (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false)) {
      const message = failure || `${this.options.label || this.options.title}返回 HTTP ${response.status}`;
      if (!response.ok && response.status >= 500) throw new ControlServiceError(message);
      throw new Error(message);
    }
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  }

  private catalog(signal?: AbortSignal): Promise<ControlCatalog> {
    if (!this.catalogPromise) {
      this.catalogPromise = this.loadCatalog(signal).catch((error) => {
        this.catalogPromise = null;
        throw error;
      });
    }
    return this.catalogPromise;
  }

  private async loadCatalog(signal?: AbortSignal): Promise<ControlCatalog> {
    const response = await micaFetch(joinUrl(this.options.baseUrl, this.options.docsPath), {
      headers: { accept: 'application/json' },
      signal: abortSignal(signal, 8000),
    }).catch((error) => {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new ControlServiceError(errorMessage(error));
    });
    const text = await response.text();
    let payload: ControlDocsPayload;
    try {
      payload = JSON.parse(text) as ControlDocsPayload;
    } catch {
      throw new Error(`${this.options.label || this.options.title}返回了非 JSON 文档（HTTP ${response.status}）`);
    }
    if (!response.ok) {
      throw new ControlServiceError(
        `${this.options.label || this.options.title}返回 HTTP ${response.status}`,
      );
    }
    const endpoints = Array.isArray(payload?.endpoints) ? payload.endpoints : [];
    if (endpoints.length === 0) throw new Error(`${this.options.label || this.options.title}没有返回端点目录`);
    const byId = new Map(
      endpoints
        .filter((endpoint) => endpoint?.id && endpoint.method !== 'SSE' && !['health', 'capabilities', 'docs', 'events'].includes(endpoint.id))
        .map((endpoint) => [endpoint.id, endpoint]),
    );
    return {
      byId,
      docs: buildControlDocs({
        server: this.options.name,
        title: this.options.title,
        usage: this.options.description,
        guide: payload.guide || '',
        endpoints,
      }),
    };
  }
}

