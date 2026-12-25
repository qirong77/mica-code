import { useRef, useState } from 'react';
import { appIcons } from '../icons.js';
import { providerProtocolLabel, SETTINGS_LABELS } from '../labels.js';
import { clickCameFromTextSelection } from '../textSelection.js';
import {
  PROVIDER_PROTOCOL_VALUES,
  isHeaderName,
  readProviderDraft,
  type ProviderDraft,
} from '../configDraft.js';
import { pairsToRecord, recordKey, recordPairs, rowIssue, type KeyValue } from '../keyValueDraft.js';
import { KeyValueRows } from './KeyValueRows.js';
import { useBodyAnimation } from './useBodyAnimation.js';
import { SecretInput } from './SecretInput.js';
import type { ConfigWebProviderTest, ConfigWebProviderTestInput } from '../../src/shared/types.js';
import { Button as ActionButton, SettingRow, Switch } from './Ui.js';
import { ArcoAction, Button, Input, Select, Tag } from './ArcoSettings.js';

type ProviderEditorProps = {
  raw: unknown;
  index: number;
  /** 取这个 provider 上某个字段的错误文案（键是字段名，不含 `providers.N.`）。 */
  errorFor(field: string): string | undefined;
  removable: boolean;
  expanded: boolean;
  /** 校验出错时强制展开，避免错误藏在折叠行里。 */
  hasError: boolean;
  disabled?: boolean;
  /** 配置页才传：用当前填的值发一次真实请求，验证这套配置能不能用。 */
  onTest?(input: ConfigWebProviderTestInput): Promise<ConfigWebProviderTest>;
  onToggleExpanded(): void;
  onChange(next: ProviderDraft): void;
  onRemove(): void;
};

/**
 * 一个服务商：折叠时是一行摘要，展开后是同一块面里的字段行。
 *
 * 所有值都来自外部 draft（受控），组件自身只留「正在输入的模型名」、折叠开关与上一次
 * 试连的结论，所以父级重新加载或撤销时不会残留旧值。默认折叠——多数时候只是看看配置，
 * 不需要每次把七八个输入框都铺开。
 */
export function ProviderEditor({
  raw,
  index,
  errorFor,
  removable,
  expanded,
  hasError,
  disabled = false,
  onTest,
  onToggleExpanded,
  onChange,
  onRemove,
}: ProviderEditorProps) {
  const fields = readProviderDraft(raw);
  const [modelInput, setModelInput] = useState('');
  const [testing, setTesting] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [testResult, setTestResult] = useState<ConfigWebProviderTest | null>(null);
  const TrashIcon = appIcons.trash;
  const ChevronIcon = appIcons.chevronRight;

  /**
   * 请求头按「一行一对」编辑，但落盘的永远是逐行结果折成的对象。
   *
   * 行状态留在本地是因为「改成一半」的那一行（名字敲了一半、两行暂时同名）不能立刻写盘，
   * 而写盘又会把它抹平；检查通过才同步进 draft。外部改掉了（切到别的服务商、重新加载、
   * 撤销）时以外部为准，否则换一个服务商会看到上一个服务商的请求头。
   */
  const identity = `${index}:${fields.id}`;
  const committedHeaders = recordKey(fields.headers);
  const [headerRows, setHeaderRows] = useState<KeyValue[]>(() => recordPairs(fields.headers));
  const headerSync = useRef({ identity, committed: committedHeaders });
  if (headerSync.current.identity !== identity || headerSync.current.committed !== committedHeaders) {
    headerSync.current = { identity, committed: committedHeaders };
    setHeaderRows(recordPairs(fields.headers));
  }
  // 错误从当前这几行直接算出来：不用额外的 state，也就不会出现「提示还在、行已经改好了」。
  const headerIssue = rowIssue(headerRows, isHeaderName);
  const headerError = headerIssue?.message ?? errorFor('headers');
  const needsFix = hasError || Boolean(headerError);
  const open = expanded || needsFix;
  const body = useBodyAnimation(open);
  const showAdvanced = advanced || Boolean(headerError);
  const headers = useBodyAnimation(showAdvanced);

  function patch(next: Partial<ProviderDraft>) {
    // 改了配置，上一次的试连结论就过期了。
    setTestResult(null);
    onChange({ ...fields, ...next });
  }

  function applyHeaderRows(next: KeyValue[]) {
    setHeaderRows(next);
    // 名字不合法或两行同名：只标出那一行，不写盘——否则保存的那份与眼前这几行对不上。
    if (rowIssue(next, isHeaderName)) return;
    const record = pairsToRecord(next) ?? {};
    headerSync.current = { identity, committed: recordKey(record) };
    patch({ headers: record });
  }

  /**
   * 试连用列表里的第一个模型：它是折叠摘要里的「N 个模型」中的第一个，也是新会话没有
   * 默认模型时会选中的那个。一个模型都没有时不发请求——没有模型名就无从验证。
   */
  const testModel = fields.models[0] ?? '';

  async function runTest() {
    if (!onTest || fields.disabled || !testModel) return;
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(
        await onTest({
          apiBase: fields.apiBase,
          apiKey: fields.apiKey,
          protocol: fields.protocol,
          headers: fields.headers,
          model: testModel,
        }),
      );
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        latencyMs: 0,
        model: testModel,
      });
    } finally {
      setTesting(false);
    }
  }

  function addModel() {
    const name = modelInput.trim();
    if (!name) return;
    if (!fields.models.includes(name)) patch({ models: [...fields.models, name] });
    setModelInput('');
  }

  function removeModel(name: string) {
    patch({ models: fields.models.filter((model) => model !== name) });
  }

  return (
    <article className={`entry-row provider-row${open ? ' is-open' : ''}`}>
      <header className="entry-row-head">
        <ArcoAction
          className="entry-row-toggle mica-arco-row"
          aria-expanded={open}
          aria-disabled={needsFix}
          title={needsFix ? '修正错误后可收起' : fields.apiBase}
          onClick={(event) => {
            if (!needsFix && !clickCameFromTextSelection(event)) onToggleExpanded();
          }}
        >
          <ChevronIcon size={13} className="entry-row-chevron" aria-hidden="true" />
          <span className="entry-row-name" title={fields.id}>
            {fields.id.trim() || '新的服务商'}
          </span>
          <span className="provider-protocol" title={providerProtocolLabel(fields.protocol)}>
            {providerProtocolLabel(fields.protocol)}
          </span>
          <span className="provider-model-count">
            {fields.disabled ? '已隐藏 · ' : ''}{fields.models.length} 个模型
          </span>
        </ArcoAction>
        {needsFix ? <span className="entry-row-flag">待修正</span> : null}
      </header>

      {body.mounted ? (
        <div {...body.foldProps} className={`settings-fold${open ? ' is-open' : ''}`}>
          <div className="provider-clip">
            <div className="entry-row-body">
              <SettingRow label="名称" required hint="会话里按这个名字引用" error={errorFor('id')}>
                <Input
                  error={Boolean(errorFor('id'))}
                  value={fields.id}
                  disabled={disabled}
                  spellCheck={false}
                  placeholder="例如 deepseek"
                  aria-label={`服务商 ${index + 1} 名称`}
                  aria-invalid={Boolean(errorFor('id'))}
                  onChange={(id) => patch({ id })}
                />
              </SettingRow>

              <SettingRow label="隐藏入口" hint="开启后不会出现在模型选择中，也不会发送请求。" error={errorFor('disabled')}>
                <Switch
                  checked={fields.disabled}
                  label={`服务商 ${fields.id || index + 1} 隐藏入口`}
                  disabled={disabled}
                  onChange={(next) => patch({ disabled: next })}
                />
              </SettingRow>

              <SettingRow label="API Base" required error={errorFor('api_base')}>
                <Input
                  error={Boolean(errorFor('api_base'))}
                  value={fields.apiBase}
                  disabled={disabled}
                  spellCheck={false}
                  placeholder="https://api.example.com"
                  aria-label={`服务商 ${index + 1} API Base`}
                  aria-invalid={Boolean(errorFor('api_base'))}
                  onChange={(apiBase) => patch({ apiBase })}
                />
              </SettingRow>

              <SettingRow label="API Key" hint="留空表示不需要鉴权" error={errorFor('api_key')}>
                <SecretInput
                  key={`${fields.id}:${open}`}
                  value={fields.apiKey}
                  disabled={disabled}
                  placeholder="sk-…"
                  ariaLabel={`服务商 ${index + 1} API Key`}
                  invalid={Boolean(errorFor('api_key'))}
                  onChange={(apiKey) => patch({ apiKey })}
                />
              </SettingRow>

              <SettingRow label="协议" error={errorFor('protocol')}>
                <Select
                  value={fields.protocol}
                  options={PROVIDER_PROTOCOL_VALUES.map((value) => ({ value, label: providerProtocolLabel(value) }))}
                  disabled={disabled}
                  aria-label={`服务商 ${index + 1} 协议`}
                  error={Boolean(errorFor('protocol'))}
                  renderFormat={() => providerProtocolLabel(fields.protocol)}
                  onChange={(protocol) => patch({ protocol })}
                />
              </SettingRow>

              <SettingRow
                label={
                  <>
                    模型
                    {fields.models.length > 0 ? <span className="config-field-count">{fields.models.length}</span> : null}
                  </>
                }
                hint={fields.models.length === 0 ? SETTINGS_LABELS.modelHint : undefined}
                error={errorFor('models')}
              >
                {fields.models.length > 0 && (
                  <div className="config-chip-list">
                    {fields.models.map((model) => (
                      <Tag
                        key={model}
                        title={model}
                        bordered
                        closable={!disabled}
                        visible
                        __closeIconProps={{ 'aria-label': `移除模型 ${model}`, title: `移除 ${model}` }}
                        onClose={() => removeModel(model)}
                      >
                        {model}
                      </Tag>
                    ))}
                  </div>
                )}
                <form
                  className="config-chip-add"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addModel();
                  }}
                >
                  <Input
                    value={modelInput}
                    disabled={disabled}
                    spellCheck={false}
                    placeholder={SETTINGS_LABELS.modelPlaceholder}
                    aria-label={`服务商 ${index + 1} 新增模型`}
                    onChange={setModelInput}
                  />
                  <Button disabled={disabled || !modelInput.trim()} onClick={addModel}>
                    添加
                  </Button>
                </form>
              </SettingRow>

              {onTest ? (
                <SettingRow
                  label="连接"
                  hint={
                    testModel
                      ? `用上面的地址与 Key 发一次最小请求（模型 ${testModel}），不写进会话。`
                      : <span>先在上面添加一个模型，才能发请求验证地址与 Key。</span>
                  }
                >
                  <div className="provider-test">
                    <Button disabled={disabled || fields.disabled || testing || !testModel} onClick={() => void runTest()}>
                      {testing ? '测试中…' : '测试连接'}
                    </Button>
                    {testResult ? (
                      <span className={`provider-test-result${testResult.ok ? ' is-ok' : ' is-error'}`}>
                        {describeTestResult(testResult)}
                      </span>
                    ) : null}
                  </div>
                </SettingRow>
              ) : null}
              <div className="provider-actions">
                <ArcoAction
                  className="provider-advanced"
                  aria-expanded={showAdvanced}
                  aria-disabled={Boolean(headerError)}
                  onClick={() => !headerError && setAdvanced(!advanced)}
                >
                  <ChevronIcon size={13} aria-hidden="true" />
                  <span>高级设置 · 请求头{headerRows.length ? ` (${headerRows.length})` : ''}</span>
                </ArcoAction>
                <ActionButton
                  variant="danger-ghost"
                  size="compact"
                  icon={<TrashIcon size={13} />}
                  title={removable ? '删除这个服务商' : '至少保留一个服务商'}
                  ariaLabel="删除服务商"
                  disabled={!removable || disabled}
                  onClick={onRemove}
                >
                  删除服务商
                </ActionButton>
              </div>
              {headers.mounted && (
                <div {...headers.foldProps} className={`settings-fold${showAdvanced ? ' is-open' : ''}`}>
                  <div className="provider-clip">
                    <div className="provider-headers">
                      <SettingRow label="请求头" hint="仅在网关要求额外请求头时填写。" error={headerError}>
                        <KeyValueRows
                          entries={headerRows}
                          namePlaceholder="名称，如 x-opencode-session"
                          valuePlaceholder="值"
                          addLabel="添加请求头"
                          disabled={disabled}
                          errorFor={(row) => (headerIssue?.index === row ? headerIssue.message : undefined)}
                          onChange={applyHeaderRows}
                        />
                      </SettingRow>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </article>
  );
}

/** 试连结果压成一行：成功给耗时与模型，失败给执行器说的那句话。 */
function describeTestResult(result: ConfigWebProviderTest): string {
  if (!result.ok) return result.message || '连接失败';
  const latency = result.latencyMs < 1000 ? `${result.latencyMs}ms` : `${(result.latencyMs / 1000).toFixed(1)}s`;
  return `连接成功 · ${latency} · ${result.model}${result.reply ? ` · 回复「${result.reply}」` : ''}`;
}
