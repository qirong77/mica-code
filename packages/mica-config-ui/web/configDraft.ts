/**
 * 配置文档的表单模型。
 *
 * 配置页不再是「一个 JSON 编辑器」，而是按字段编辑；这份文件负责把 JSON 与表单之间来回
 * 转换，并且只用纯函数实现，好在没有 DOM 的环境里测：
 *
 * - **不丢字段**：表单只认识 providers 这类已知字段，其余键（mcpServers、
 *   capabilityDefaults，以及任何我们还不认识的字段）原样留在 draft 上写回去。provider 项里
 *   的未知字段同样保留，只覆盖表单管得着的那几个。
 * - **键顺序稳定**：写入前按固定顺序排列已知键，未知键保持原顺序跟在后面，避免每次保存都
 *   把文件重排一遍。
 * - **空值即删键**：可选字段留空时不写 `""`，直接删掉键，保证文件干净、校验也不会因为
 *   空数组报错（`models: []` 不合法）。
 */

import { isRecord } from '@packages/mica-common/guards.js';
import {
  PROVIDER_PROTOCOLS,
  isProviderProtocol,
  type ProviderProtocol,
} from '@packages/mica-config/providerProtocol.js';

export const PROVIDER_PROTOCOL_VALUES = PROVIDER_PROTOCOLS;
export type ProviderProtocolValue = ProviderProtocol;
export const DEFAULT_PROVIDER_PROTOCOL: ProviderProtocolValue = 'openai_chat_completions';

/** 表单已知的顶层字段，其余一律当「高级字段」原样保留。 */
export const KNOWN_CONFIG_KEYS = ['providers', 'defaultModel', 'mcpServers', 'capabilityDefaults'] as const;
const CONFIG_KEY_ORDER: readonly string[] = KNOWN_CONFIG_KEYS;
const PROVIDER_KEY_ORDER = [
  'id',
  'disabled',
  'api_base',
  'api_key',
  'protocol',
  'models',
  'headers',
  // 表单不再编辑这一项（effort 是否发送由模型规则按模型名判定），但保留排序位置，
  // 免得旧配置里已有的值被挪到文件末尾。
  'supportsEffort',
];

export type ConfigDraft = Record<string, unknown>;

export type DefaultModelDraft = {
  provider: string;
  model: string;
  effort: string;
};

export type ProviderDraft = {
  id: string;
  disabled: boolean;
  apiBase: string;
  apiKey: string;
  protocol: ProviderProtocolValue;
  models: string[];
  /** 每次请求都要带的额外头；表单按「名字 → 值」编辑，空对象表示不带。 */
  headers: Record<string, string>;
};

/** `key` 是点分路径（`providers.0.id`），页面按它定位到具体输入框。 */
export type ConfigDraftIssue = { key: string; message: string };

export function parseConfigDraft(text: string): { draft: ConfigDraft | null; error: string | null } {
  if (!text.trim()) return { draft: {}, error: null };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { draft: null, error: '配置文件的根节点必须是对象' };
    return { draft: parsed, error: null };
  } catch (error) {
    return { draft: null, error: error instanceof Error ? error.message : '不是有效的 JSON' };
  }
}

/** 按固定顺序序列化：已知键在前，其余保持原顺序。 */
export function serializeConfigDraft(draft: ConfigDraft): string {
  return `${JSON.stringify(orderKeys(draft, CONFIG_KEY_ORDER), null, 2)}\n`;
}

export function providerEntries(draft: ConfigDraft): unknown[] {
  return Array.isArray(draft.providers) ? draft.providers : [];
}

export function readDefaultModelDraft(draft: ConfigDraft): DefaultModelDraft {
  const record = isRecord(draft.defaultModel) ? draft.defaultModel : {};
  return { provider: text(record.provider), model: text(record.model), effort: text(record.effort) };
}

export function writeDefaultModelDraft(draft: ConfigDraft, fields: DefaultModelDraft): ConfigDraft {
  const next = { ...draft };
  const provider = fields.provider.trim();
  const model = fields.model.trim();
  const effort = fields.effort.trim();
  if (!provider && !model && !effort) {
    delete next.defaultModel;
  } else {
    next.defaultModel = { provider, model, ...(effort ? { effort } : {}) };
  }
  return next;
}

export function readProviderDraft(raw: unknown): ProviderDraft {
  const record = isRecord(raw) ? raw : {};
  return {
    id: text(record.id),
    disabled: record.disabled === true,
    apiBase: text(record.api_base),
    apiKey: text(record.api_key),
    protocol: isProviderProtocol(record.protocol) ? record.protocol : DEFAULT_PROVIDER_PROTOCOL,
    models: Array.isArray(record.models) ? record.models.filter(isNonEmptyText) : [],
    headers: readHeaderRecord(record.headers),
  };
}

export function writeProviderDraft(draft: ConfigDraft, index: number, fields: ProviderDraft): ConfigDraft {
  const providers = [...providerEntries(draft)];
  providers[index] = buildProviderRecord(providers[index], fields);
  return { ...draft, providers };
}

/** 新服务商的空白草稿（id 取一个未占用的默认名），供「添加服务商」弹窗先编辑再写入。 */
export function newProviderDraft(draft: ConfigDraft): ProviderDraft {
  return {
    id: uniqueProviderId(providerEntries(draft)),
    disabled: false,
    apiBase: '',
    apiKey: '',
    protocol: DEFAULT_PROVIDER_PROTOCOL,
    models: [],
    headers: {},
  };
}

export function addProviderDraft(draft: ConfigDraft, fields: ProviderDraft = newProviderDraft(draft)): ConfigDraft {
  const providers = [...providerEntries(draft)];
  providers.push(buildProviderRecord(undefined, fields));
  return { ...draft, providers };
}

export function removeProviderDraft(draft: ConfigDraft, index: number): ConfigDraft {
  return { ...draft, providers: providerEntries(draft).filter((_, current) => current !== index) };
}

/**
 * 写盘前的本地校验，`key` 与 `ConfigDraftIssue` 一致。
 *
 * 真正的权威仍是服务端的 `validate-config`（`writeConfigFile` 会跑一遍并把错误抛回来），
 * 这里只求「按字段提示」，不必逐条对齐措辞。
 */
export function validateConfigDraft(draft: ConfigDraft): ConfigDraftIssue[] {
  const issues: ConfigDraftIssue[] = [];
  const providers = draft.providers;

  if (!Array.isArray(providers) || providers.length === 0) {
    issues.push({ key: 'providers', message: '至少需要一个服务商，否则无法发送消息' });
  } else {
    const seen = new Map<string, number>();
    providers.forEach((raw, index) => {
      const base = `providers.${index}`;
      if (!isRecord(raw)) {
        issues.push({ key: base, message: '这一项必须是对象' });
        return;
      }
      const id = text(raw.id).trim();
      if (!id) {
        issues.push({ key: `${base}.id`, message: '标识不能为空' });
      } else if (seen.has(id)) {
        issues.push({ key: `${base}.id`, message: `标识与第 ${(seen.get(id) ?? 0) + 1} 个服务商重复` });
      } else {
        seen.set(id, index);
      }
      if (!isNonEmptyText(raw.api_base)) {
        issues.push({ key: `${base}.api_base`, message: 'API Base 不能为空' });
      }
      if (!isProviderProtocol(raw.protocol)) {
        issues.push({ key: `${base}.protocol`, message: '请选择支持的模型协议' });
      }
      if (raw.models !== undefined && !(Array.isArray(raw.models) && raw.models.every(isNonEmptyText))) {
        issues.push({ key: `${base}.models`, message: '模型列表必须是非空字符串' });
      }
      if (raw.supportsEffort !== undefined && typeof raw.supportsEffort !== 'boolean') {
        issues.push({ key: `${base}.supportsEffort`, message: '只能是开或关' });
      }
      if (raw.headers !== undefined) {
        const headers = raw.headers;
        if (!isRecord(headers) || Object.values(headers).some((value) => typeof value !== 'string')) {
          issues.push({ key: `${base}.headers`, message: '请求头必须是「名字: 值」的字符串键值' });
        } else {
          const badName = Object.keys(headers).find((name) => !HTTP_HEADER_NAME.test(name.trim()));
          if (badName !== undefined) {
            issues.push({ key: `${base}.headers`, message: `请求头名字不合法：${badName}` });
          } else if (Object.values(headers).some((value) => /[\r\n]/.test(value as string))) {
            issues.push({ key: `${base}.headers`, message: '请求头的值里不能有换行' });
          }
        }
      }
      if (raw.disabled !== undefined && typeof raw.disabled !== 'boolean') {
        issues.push({ key: `${base}.disabled`, message: '禁用只能是开或关' });
      }
      if (raw.api_key !== undefined && typeof raw.api_key !== 'string') {
        issues.push({ key: `${base}.api_key`, message: '必须是字符串' });
      }
    });
  }

  if (draft.defaultModel !== undefined) {
    const defaults = draft.defaultModel;
    if (!isRecord(defaults)) {
      issues.push({ key: 'defaultModel', message: '默认模型必须是对象，或清除配置' });
    } else {
      if (!isNonEmptyText(defaults.provider)) {
        issues.push({ key: 'defaultModel.provider', message: '请选择默认模型的服务商' });
      } else if (!providerEntries(draft).some((raw) => isRecord(raw) && raw.id === defaults.provider)) {
        issues.push({ key: 'defaultModel.provider', message: '服务商不存在，请重新选择或清除默认模型' });
      }
      const provider = providerEntries(draft).find((raw) => isRecord(raw) && raw.id === defaults.provider);
      if (!isNonEmptyText(defaults.model)) {
        issues.push({ key: 'defaultModel.model', message: '默认模型名称不能为空' });
      } else if (isRecord(provider) && (!Array.isArray(provider.models) || !provider.models.includes(defaults.model))) {
        issues.push({ key: 'defaultModel.model', message: '默认模型不在该服务商的模型列表中' });
      }
      if (
        defaults.effort !== undefined &&
        (typeof defaults.effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(defaults.effort))
      ) {
        issues.push({ key: 'defaultModel.effort', message: 'Effort 必须是合法档位名，或留空使用模型默认值' });
      }
    }
  }

  return issues;
}

/** 把 issue 列表压成「点分路径 → 文案」，页面按字段取用。 */
export function issueMap(draft: ConfigDraft): Map<string, string> {
  return new Map(validateConfigDraft(draft).map((issue) => [issue.key, issue.message]));
}

function buildProviderRecord(raw: unknown, fields: ProviderDraft): ConfigDraft {
  const next: ConfigDraft = { ...(isRecord(raw) ? raw : {}) };
  const id = fields.id.trim();
  const apiBase = fields.apiBase.trim();

  // name 已并入 id：旧配置里残留的显示名称不再有对应字段，写盘时一并清掉。
  delete next.name;
  // 模型列表地址已移除（模型全由用户手填）：旧配置里残留的键同样清掉。
  delete next.get_model_url;
  if (id) next.id = id;
  else delete next.id;
  if (fields.disabled) next.disabled = true;
  else delete next.disabled;
  if (apiBase) next.api_base = apiBase;
  else delete next.api_base;
  // api_key：原本有键就保留（空串表示「显式清空」），原本没有、现在也没填就不写。
  if (fields.apiKey || 'api_key' in next) next.api_key = fields.apiKey;
  next.protocol = fields.protocol;
  // 空数组在 validate-config 里是错误，所以留空就删键。
  if (fields.models.length > 0) next.models = [...fields.models];
  else delete next.models;
  const headers = normalizeHeaders(fields.headers);
  if (headers) next.headers = headers;
  else delete next.headers;

  return orderKeys(next, PROVIDER_KEY_ORDER);
}

/** RFC 9110 的 token：与 `validate-config` 里的同一条规则，页面先用它按住输入。 */
const HTTP_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

/** 头名是否合法：表单逐行检查与整体校验用同一条规则。 */
export function isHeaderName(name: string): boolean {
  return HTTP_HEADER_NAME.test(name.trim());
}

function readHeaderRecord(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = name.trim();
    if (key && typeof value === 'string') headers[key] = value;
  }
  return headers;
}

/**
 * 逐行编辑结果 → 配置文档里的对象：名称留空的行丢弃（写不出没有名字的键），值原样保留。
 *
 * 空值不丢：`x-empty:` 是合法的头，界面上也还显示着这一行，写盘时删掉就等于「看得见、
 * 存不下」，下次刷新它又回来。
 */
function normalizeHeaders(headers: Record<string, string>): Record<string, string> | undefined {
  const entries = Object.entries(headers).flatMap(([name, value]) => {
    const key = name.trim();
    return key ? [[key, value] as [string, string]] : [];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function uniqueProviderId(providers: unknown[]): string {
  const taken = new Set(providers.map((raw) => (isRecord(raw) ? text(raw.id) : '')));
  if (!taken.has('provider')) return 'provider';
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `provider-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `provider-${Date.now()}`;
}

function orderKeys(record: ConfigDraft, order: readonly string[]): ConfigDraft {
  const ordered: ConfigDraft = {};
  for (const key of order) {
    if (key in record) ordered[key] = record[key];
  }
  for (const [key, value] of Object.entries(record)) {
    if (!order.includes(key)) ordered[key] = value;
  }
  return ordered;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
