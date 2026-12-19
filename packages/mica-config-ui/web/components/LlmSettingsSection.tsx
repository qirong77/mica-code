import { useState } from 'react';
// 深路径而不是包入口：mica-common 的 index 会一起导出读写文件的模块，
// 浏览器侧只认这个纯函数的子模块。
import { resolveUseDefaultModel } from '@packages/mica-common/pluginLlm.js';
import type { ConfigWebPluginLlm, ConfigWebPluginLlmTest, ConfigWebPluginSetting } from '../../src/shared/types.js';
import { Button, SettingRow, SettingsGroup, Tag } from './Ui.js';
import { Select } from './ArcoSettings.js';
import { PluginSettingInput } from './PluginSettingInput.js';
import { filterSelectOptions } from './selectMenuModel.js';

/**
 * 「这个插件要一个模型」的唯一样子。
 *
 * 配置页的插件详情与桌面端的会话设置都用这一份：插件作者只声明清单里的 `llm`，
 * 不需要自己写模型表单，两个宿主也不会各长出一个「模型在哪填」的界面。
 *
 * - 默认跟随配置页的默认模型（`defaultModel`，未配置时取第一个启用服务商）；
 * - 关掉后从配置里**已启用的服务商**与它们的模型列表里选，不需要再手填接口地址与 Key；
 * - 自定义的服务商 / 模型调用失败时，`ctx.llm` 会自动降级为默认模型；
 * - 右侧的状态只回答「配置齐没齐」，能不能通由「测试连接」回答（会话设置里不提供，
 *   它测的是配置页的配置，测出问题也会让人误以为是会话里的值）。
 */
export function LlmSettingsSection({
  llm,
  fields,
  values,
  errors,
  onChange,
  disabled,
  onTest,
  overrides,
  onReset,
}: {
  /** 清单没有 `llm` 声明时为 null：组件什么也不画，宿主不必自己判断。 */
  llm: ConfigWebPluginLlm | null;
  /** 全部插件字段；组件自己挑出 `group: 'llm'` 的那几项。 */
  fields: ConfigWebPluginSetting[];
  values: Record<string, string>;
  errors: { key: string; label: string; message: string }[];
  onChange: (key: string, value: string) => void;
  disabled?: boolean;
  /** 配置页才传：发一次真实请求验证。 */
  onTest?: (values: Record<string, string>) => Promise<ConfigWebPluginLlmTest>;
  /** 会话设置才传：本会话覆盖过的字段。 */
  overrides?: Record<string, string>;
  onReset?: (key: string) => void;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConfigWebPluginLlmTest | null>(null);
  if (!llm) return null;

  const llmFields = fields.filter((field) => field.group === 'llm');
  const switchField = llmFields.find((field) => field.key === 'useDefaultModel');
  const providerField = llmFields.find((field) => field.key === 'provider');
  const modelField = llmFields.find((field) => field.key === 'model');
  // 开关是「跟随默认模型 / 自定义服务商与模型」的二选一，与内核用同一个判定。
  const followsDefault = resolveUseDefaultModel(values);

  const providers = llm.providers ?? [];
  const providerValue = (values.provider ?? '').trim();
  const modelValue = (values.model ?? '').trim();
  const selectedProvider = providers.find((provider) => provider.id === providerValue);
  const providerOptions = providers.map((provider) => ({ value: provider.id, label: provider.id }));
  const modelOptions = (selectedProvider?.models ?? []).map((model) => ({ value: model, label: model }));

  const runTest = async () => {
    if (!onTest) return;
    setTesting(true);
    setResult(null);
    try {
      // 传当前表单值：用户不必先保存再测。
      setResult(await onTest(values));
    } catch (error) {
      setResult({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        latencyMs: 0,
        model: '',
      });
    } finally {
      setTesting(false);
    }
  };

  const resetButton = (key: string) =>
    overridden(overrides, key) ? (
      <Button
        variant="ghost"
        size="compact"
        className="session-plugin-reset"
        disabled={disabled}
        onClick={() => onReset?.(key)}
      >
        跟随默认
      </Button>
    ) : null;

  return (
    <SettingsGroup
      title={llm.label}
      description={llm.description}
      actions={
        <>
          {/* 这里只说「配置齐没齐」：能不能通由「测试连接」回答，别让标签替它下结论。 */}
          <Tag tone={llm.configured ? 'green' : 'red'}>{llm.configured ? '已配置' : '待配置'}</Tag>
          {onTest ? (
            <Button variant="ghost" disabled={disabled || testing} onClick={() => void runTest()}>
              {testing ? '测试中…' : '测试连接'}
            </Button>
          ) : null}
        </>
      }
    >
      {switchField ? (
        <SettingRow
          label={
            <>
              {switchField.label}
              {overridden(overrides, switchField.key) ? <span className="session-plugin-tag">仅本会话</span> : null}
            </>
          }
          hint={switchField.description}
          error={errors.find((issue) => issue.key === switchField.key)?.message}
          htmlFor={`plugin-setting-${switchField.key}`}
        >
          <div className="plugin-llm-control">
            <PluginSettingInput
              field={switchField}
              disabled={disabled ?? false}
              invalid={false}
              value={followsDefault ? 'true' : 'false'}
              onChange={(next) => {
                onChange(switchField.key, next);
                setResult(null);
              }}
            />
            {resetButton(switchField.key)}
          </div>
        </SettingRow>
      ) : null}

      {followsDefault ? (
        <SettingRow
          label="默认模型"
          hint={
            llm.configured
              ? '请求失败时会自动降级到这里；在「配置」页修改默认模型后，插件跟着走。'
              : '配置页里还没有可用的默认模型，请先在「配置」页添加服务商与模型。'
          }
        >
          <span className="plugin-llm-summary">{llm.summary}</span>
        </SettingRow>
      ) : (
        <>
          <SettingRow
            label={
              <>
                服务商
                <span className="plugin-setting-required">必填</span>
                {overridden(overrides, 'provider') ? <span className="session-plugin-tag">仅本会话</span> : null}
              </>
            }
            hint={providerField?.description}
            error={errors.find((issue) => issue.key === 'provider')?.message}
            htmlFor="plugin-setting-provider"
          >
            <div className="plugin-llm-control">
              <Select
                id="plugin-setting-provider"
                value={providerValue || undefined}
                options={providerOptions}
                placeholder={providers.length === 0 ? '配置页里还没有可用的服务商' : '选择服务商'}
                disabled={disabled || providers.length === 0}
                showSearch
                filterOption={(query, option) =>
                  filterSelectOptions(
                    [{ value: String((option.props as { value: unknown }).value) }],
                    query,
                  ).length > 0
                }
                renderFormat={() =>
                  providerOptions.find((option) => option.value === providerValue)?.label ??
                  (providerValue ? `${providerValue}（不可用）` : '')
                }
                error={errors.some((issue) => issue.key === 'provider')}
                aria-label="插件模型服务商"
                onChange={(next: string) => {
                  onChange('provider', next);
                  // 换服务商后旧模型多半不在新列表里：一并清掉，让用户在新列表里重选。
                  const nextModels = providers.find((provider) => provider.id === next)?.models ?? [];
                  if (next && !nextModels.includes(modelValue)) onChange('model', '');
                  setResult(null);
                }}
              />
              {resetButton('provider')}
            </div>
          </SettingRow>

          <SettingRow
            label={
              <>
                模型
                <span className="plugin-setting-required">必填</span>
                {overridden(overrides, 'model') ? <span className="session-plugin-tag">仅本会话</span> : null}
              </>
            }
            hint={modelField?.description}
            error={errors.find((issue) => issue.key === 'model')?.message}
            htmlFor="plugin-setting-model"
          >
            <div className="plugin-llm-control">
              <Select
                id="plugin-setting-model"
                value={modelOptions.some((option) => option.value === modelValue) ? modelValue : undefined}
                options={modelOptions}
                placeholder={
                  !providerValue
                    ? '请先选择服务商'
                    : modelOptions.length === 0
                      ? '该服务商还没有配置模型'
                      : '选择模型'
                }
                disabled={disabled || !providerValue || modelOptions.length === 0}
                showSearch
                filterOption={(query, option) =>
                  filterSelectOptions(
                    [{ value: String((option.props as { value: unknown }).value) }],
                    query,
                  ).length > 0
                }
                renderFormat={() =>
                  modelOptions.find((option) => option.value === modelValue)?.label ??
                  (modelValue ? `${modelValue}（不可用）` : '')
                }
                error={errors.some((issue) => issue.key === 'model')}
                aria-label="插件模型"
                onChange={(next: string) => {
                  onChange('model', next);
                  setResult(null);
                }}
              />
              {resetButton('model')}
            </div>
          </SettingRow>
        </>
      )}

      {result ? <TestResult result={result} /> : null}
      {!result && !llm.configured ? (
        <p className="plugin-llm-hint">
          {followsDefault
            ? '配置页里还没有可用的默认模型，测试会直接给出原因。'
            : '选好服务商与模型后可以点「测试连接」先确认一次。'}
        </p>
      ) : null}
    </SettingsGroup>
  );
}

function overridden(overrides: Record<string, string> | undefined, key: string): boolean {
  return Boolean(overrides && Object.prototype.hasOwnProperty.call(overrides, key));
}

function TestResult({ result }: { result: ConfigWebPluginLlmTest }) {
  return (
    <p className={`plugin-llm-result${result.ok ? ' is-ok' : ' is-error'}`}>
      {result.ok
        ? `连接成功 · ${result.latencyMs < 1000 ? `${result.latencyMs}ms` : `${(result.latencyMs / 1000).toFixed(1)}s`} · ${result.model}${result.reply ? ` · 回复「${result.reply}」` : ''}`
        : result.message || '连接失败'}
    </p>
  );
}
