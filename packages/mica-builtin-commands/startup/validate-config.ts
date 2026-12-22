import { isRecord } from '@packages/mica-common/guards.js';
import { PROVIDER_PROTOCOLS, isEffortLevelName, isProviderProtocol } from '@packages/mica-config/types.js';

export { PROVIDER_PROTOCOLS };
export const DEFAULT_PROVIDER_PROTOCOL = PROVIDER_PROTOCOLS[0];

export type ConfigIssue = {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
  suggestion?: string;
};

export type ConfigChange = { path: string; value: unknown };

export type ConfigValidationResult = {
  ok: boolean;
  config: unknown;
  changed: boolean;
  changes: ConfigChange[];
  issues: ConfigIssue[];
};

export class ConfigValidationError extends Error {
  readonly issues: ConfigIssue[];
  readonly configPath: string;

  constructor(issues: ConfigIssue[], configPath: string) {
    super(formatConfigValidationIssues(issues, configPath));
    this.name = 'ConfigValidationError';
    this.issues = issues;
    this.configPath = configPath;
  }
}

export function validateConfigText(content: string, configPath = 'settings://config'): ConfigValidationResult {
  const parsed = parseConfigText(content, configPath);
  if (!parsed.ok) return parsed;
  return validateConfig(parsed.config);
}

export function validateConfig(input: unknown): ConfigValidationResult {
  const { config, changed, changes } = applyConfigDefaults(input);
  const issues: ConfigIssue[] = [];
  const add = (severity: ConfigIssue['severity'], code: string, path: string, message: string, suggestion?: string) => {
    issues.push({ severity, code, path, message, ...(suggestion ? { suggestion } : {}) });
  };

  if (!isRecord(config)) {
    add('error', 'config_invalid', '$', '配置文件根节点必须是 object。');
    return validationResult(config, changed, changes, issues);
  }

  if (!Array.isArray(config.providers) || config.providers.length === 0) {
    add('error', 'providers_empty', 'providers', '"providers" 必须是非空数组。', '请至少配置一个 provider。');
    return validationResult(config, changed, changes, issues);
  }

  const seenProviderIds = new Map<string, number>();
  (config.providers as unknown[]).forEach((provider, index) => {
    const providerPath = `providers[${index}]`;
    if (!isRecord(provider)) {
      add('error', 'provider_invalid', providerPath, 'provider 配置项必须是 object。');
      return;
    }

    if (!isNonEmptyString(provider.id)) {
      add('error', 'provider_id_empty', `${providerPath}.id`, 'provider id 不能为空。');
    } else {
      const firstIndex = seenProviderIds.get(provider.id);
      if (firstIndex === undefined) {
        seenProviderIds.set(provider.id, index);
      } else {
        add(
          'error',
          'provider_id_duplicate',
          `${providerPath}.id`,
          `provider id "${provider.id}" 重复。`,
          `请修改 providers[${index}].id 或 providers[${firstIndex}].id，确保每个 provider id 唯一。`,
        );
      }
    }

    const providerName = isNonEmptyString(provider.id) ? provider.id : `providers[${index}]`;
    if (provider.disabled !== undefined && typeof provider.disabled !== 'boolean') {
      add(
        'error',
        'provider_disabled_invalid',
        `${providerPath}.disabled`,
        `provider "${providerName}" 的 disabled 必须是 boolean。`,
      );
    }

    if (!isNonEmptyString(provider.api_base)) {
      add(
        'error',
        'provider_api_base_empty',
        `${providerPath}.api_base`,
        `provider "${providerName}" 的 api_base 不能为空。`,
      );
    }
    if (!isProviderProtocol(provider.protocol)) {
      add(
        'error',
        'provider_protocol_invalid',
        `${providerPath}.protocol`,
        `provider "${providerName}" 的 protocol 必须是 ${PROVIDER_PROTOCOLS.join(' | ')}。`,
      );
    }
    if (provider.models !== undefined && !isNonEmptyStringArray(provider.models)) {
      add(
        'error',
        'provider_models_invalid',
        `${providerPath}.models`,
        `provider "${providerName}" 的 models 必须是非空字符串数组。`,
      );
    }
    if (provider.supportsEffort !== undefined && typeof provider.supportsEffort !== 'boolean') {
      add(
        'error',
        'provider_supports_effort_invalid',
        `${providerPath}.supportsEffort`,
        `provider "${providerName}" 的 supportsEffort 必须是 boolean。`,
      );
    }
    if (
      provider.effortLevels !== undefined &&
      (!Array.isArray(provider.effortLevels) ||
        provider.effortLevels.length === 0 ||
        provider.effortLevels.some((level) => !isEffortLevelName(level)))
    ) {
      add(
        'error',
        'provider_effort_levels_invalid',
        `${providerPath}.effortLevels`,
        `provider "${providerName}" 的 effortLevels 必须是档位名数组（如 ["low","medium","high"]）。`,
      );
    }
    if (provider.api_key !== undefined && typeof provider.api_key !== 'string') {
      add(
        'error',
        'provider_api_key_invalid',
        `${providerPath}.api_key`,
        `provider "${providerName}" 的 api_key 必须是字符串。`,
      );
    } else if (!isNonEmptyString(provider.api_key)) {
      add(
        'warning',
        'provider_api_key_missing',
        `${providerPath}.api_key`,
        `provider "${providerName}" 没有配置 api_key。`,
        '可以启动 UI，但发送消息前需要配置 api_key。',
      );
    }
    validateProviderHeaders(provider.headers, `${providerPath}.headers`, providerName, add);
  });

  if (config.defaultModel !== undefined) {
    const defaults = config.defaultModel;
    if (!isRecord(defaults)) {
      add('error', 'default_model_invalid', 'defaultModel', 'defaultModel 必须是包含 provider、model 的 object。');
    } else {
      const provider = config.providers.find((item) => isRecord(item) && item.id === defaults.provider);
      if (!isNonEmptyString(defaults.provider)) {
        add(
          'error',
          'default_model_provider_invalid',
          'defaultModel.provider',
          '默认模型的 provider 必须是非空字符串。',
        );
      } else if (!provider) {
        add(
          'error',
          'default_model_provider_missing',
          'defaultModel.provider',
          `找不到默认模型的 provider "${defaults.provider}"。`,
        );
      }
      if (!isNonEmptyString(defaults.model)) {
        add('error', 'default_model_name_invalid', 'defaultModel.model', '默认模型的 model 必须是非空字符串。');
      } else if (isRecord(provider) && (!Array.isArray(provider.models) || !provider.models.includes(defaults.model))) {
        add(
          'error',
          'default_model_unavailable',
          'defaultModel.model',
          `默认模型 "${defaults.model}" 不在该 provider 的 models 列表中。`,
        );
      }
      if (defaults.effort !== undefined && !isEffortLevelName(defaults.effort)) {
        add(
          'error',
          'default_model_effort_invalid',
          'defaultModel.effort',
          '默认模型的 effort 必须是合法档位名（如 low、high、max）。',
        );
      }
    }
  }

  if (config.defaultRole !== undefined && !isNonEmptyString(config.defaultRole)) {
    add('error', 'default_role_invalid', 'defaultRole', '默认 Role 必须是非空字符串。');
  }

  validateMcpServers(config.mcpServers, add);

  return validationResult(config, changed, changes, issues);
}

export function assertValidConfig(result: ConfigValidationResult, configPath = 'settings://config'): ConfigValidationResult {
  if (!result.ok) throw new ConfigValidationError(result.issues, configPath);
  return result;
}

export function formatConfigValidationIssues(issues: ConfigIssue[], configPath = 'settings://config'): string {
  if (issues.length === 0) return `配置文件正常：${configPath}`;
  const lines = [`配置文件有问题：${configPath}`];
  for (const issue of issues) {
    lines.push('', `[${issue.severity}] ${issue.path}`, issue.message);
    if (issue.suggestion) lines.push(`建议：${issue.suggestion}`);
  }
  return lines.join('\n');
}

function applyConfigDefaults(input: unknown): { config: unknown; changed: boolean; changes: ConfigChange[] } {
  if (!isRecord(input) || !Array.isArray(input.providers)) {
    return { config: input, changed: false, changes: [] };
  }

  const changes: ConfigChange[] = [];
  const providers = (input.providers as unknown[]).map((provider, index) => {
    if (!isRecord(provider) || provider.protocol !== undefined) return provider;
    changes.push({
      path: `providers[${index}].protocol`,
      value: DEFAULT_PROVIDER_PROTOCOL,
    });
    return { ...provider, protocol: DEFAULT_PROVIDER_PROTOCOL };
  });

  return {
    config: changes.length > 0 ? { ...input, providers } : input,
    changed: changes.length > 0,
    changes,
  };
}

/**
 * 服务商的额外请求头：名字必须是合法的 HTTP 头名，值不能换行。
 *
 * 这里挡的是「拼错的名字」和「把整段配置粘进值里」：头名不合法时多数 SDK 会直接抛错，
 * 而带换行的值等于让调用方把一个头拆成两个——两者都该在写盘前说清楚。
 */
function validateProviderHeaders(
  headers: unknown,
  path: string,
  providerName: string,
  add: (severity: ConfigIssue['severity'], code: string, path: string, message: string, suggestion?: string) => void,
): void {
  if (headers === undefined) return;
  if (!isStringRecord(headers)) {
    add(
      'error',
      'provider_headers_invalid',
      path,
      `provider "${providerName}" 的 headers 必须是字符串键值 object。`,
    );
    return;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!HTTP_HEADER_NAME.test(name.trim())) {
      add(
        'error',
        'provider_header_name_invalid',
        `${path}.${name}`,
        `provider "${providerName}" 的请求头名字不合法："${name}"。`,
        '头名只能由字母、数字与 !#$%&\'*+-.^_`|~ 组成，例如 x-opencode-session。',
      );
    }
    if (/[\r\n]/.test(value)) {
      add(
        'error',
        'provider_header_value_invalid',
        `${path}.${name}`,
        `provider "${providerName}" 的请求头 "${name}" 的值里不能有换行。`,
      );
    }
  }
}

/** RFC 9110 的 token：头名只允许这些字符。 */
const HTTP_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

function validateMcpServers(
  mcpServers: unknown,
  add: (severity: ConfigIssue['severity'], code: string, path: string, message: string, suggestion?: string) => void,
): void {
  if (mcpServers === undefined) return;
  if (!isRecord(mcpServers)) {
    add('error', 'mcp_servers_invalid', 'mcpServers', '"mcpServers" 必须是 object。');
    return;
  }

  for (const [name, server] of Object.entries(mcpServers)) {
    const path = `mcpServers.${name}`;
    if (!isRecord(server)) {
      add('error', 'mcp_server_invalid', path, `MCP server "${name}" 必须是 object。`);
      continue;
    }

    if ('url' in server) {
      if (!isNonEmptyString(server.url)) {
        add('error', 'mcp_server_url_invalid', `${path}.url`, `MCP server "${name}" 的 url 不能为空。`);
      }
      if (server.type !== undefined && server.type !== 'http') {
        add('error', 'mcp_server_type_invalid', `${path}.type`, `MCP server "${name}" 的 type 必须是 http。`);
      }
      if (server.headers !== undefined && !isStringRecord(server.headers)) {
        add(
          'error',
          'mcp_server_headers_invalid',
          `${path}.headers`,
          `MCP server "${name}" 的 headers 必须是字符串键值 object。`,
        );
      }
      continue;
    }

    if (!isNonEmptyString(server.command)) {
      add('error', 'mcp_server_command_invalid', `${path}.command`, `MCP server "${name}" 的 command 不能为空。`);
    }
    if (server.args !== undefined && !isStringArray(server.args)) {
      add('error', 'mcp_server_args_invalid', `${path}.args`, `MCP server "${name}" 的 args 必须是字符串数组。`);
    }
    if (server.env !== undefined && !isStringRecord(server.env)) {
      add('error', 'mcp_server_env_invalid', `${path}.env`, `MCP server "${name}" 的 env 必须是字符串键值 object。`);
    }
    for (const field of ['stderr', 'cwd'] as const) {
      if (server[field] !== undefined && typeof server[field] !== 'string') {
        add(
          'error',
          `mcp_server_${field}_invalid`,
          `${path}.${field}`,
          `MCP server "${name}" 的 ${field} 必须是字符串。`,
        );
      }
    }
  }
}

function parseConfigText(content: string, configPath: string): ConfigValidationResult {
  try {
    return { ok: true, config: JSON.parse(content), changed: false, changes: [], issues: [] };
  } catch (error) {
    return validationResult(
      null,
      false,
      [],
      [
        {
          severity: 'error',
          code: 'json_invalid',
          path: '$',
          message: error instanceof Error ? error.message : '配置文件不是有效的 JSON。',
          suggestion: `请修复 ${configPath} 的 JSON 语法。`,
        },
      ],
    );
  }
}

function validationResult(
  config: unknown,
  changed: boolean,
  changes: ConfigChange[],
  issues: ConfigIssue[],
): ConfigValidationResult {
  return {
    ok: !issues.some((issue) => issue.severity === 'error'),
    config,
    changed,
    changes,
    issues,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}
