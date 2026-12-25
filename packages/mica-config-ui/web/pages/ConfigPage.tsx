import { useEffect, useMemo, useRef, useState } from 'react';
import { TextEditor } from '../components/TextEditor.js';
import { confirmDialog } from '../components/DialogHost.js';
import { PageFrame } from '../components/PageFrame.js';
import { ProviderEditor } from '../components/ProviderEditor.js';
import { AddProviderDialog } from '../components/AddProviderDialog.js';
import { Button, Input, Select } from '../components/ArcoSettings.js';
import { Alert, SaveStatus, SettingRow, SettingsGroup } from '../components/Ui.js';
import { readConfigFile, testProvider, writeConfigFile } from '../api.js';
import { appIcons } from '../icons.js';
import {
  addProviderDraft,
  issueMap,
  parseConfigDraft,
  providerEntries,
  readDefaultModelDraft,
  readProviderDraft,
  removeProviderDraft,
  serializeConfigDraft,
  validateConfigDraft,
  writeDefaultModelDraft,
  writeProviderDraft,
  type ConfigDraft,
  type ProviderDraft,
} from '../configDraft.js';
import type { ConfigWebFilePayload, ConfigWebSource } from '../../src/shared/types.js';
import { useAutoSave } from '../useAutoSave.js';
import { filterSelectOptions } from '../components/selectMenuModel.js';
import type { SettingResult } from '../settingsSearch.js';

/**
 * settings://config 的配置页。
 *
 * 以前这里是个裸 JSON 编辑器：字段全靠记，写错一个逗号就保存不了。现在按字段编辑——
 * 表单只覆盖有结构的部分（providers、defaultModel），其余内容（mcpServers、
 * capabilityDefaults、未来新增的键）在右上角的「编辑 JSON」里原样可见可改，写盘时不会丢。
 *
 * 没有保存按钮：改动停下就自动写盘。本地校验不过（必填项没填、JSON 还没写完）时先不写，
 * 页面上照旧提示哪里要修——自动保存的前提是别把一份会让 CLI 起不来的配置落盘。
 */
export function ConfigPage({ jump }: { jump?: SettingResult | null } = {}) {
  const [draft, setDraft] = useState<ConfigDraft | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  /** 整份 JSON 编辑：表单与编辑器是同一页的两种形态，切换不丢内容。 */
  const [jsonMode, setJsonMode] = useState(false);
  const [path, setPath] = useState('');
  /** 这份配置实际存在哪：云端账号或本机 SQLite。 */
  const [source, setSource] = useState<ConfigWebSource | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  /** 「添加服务商」弹窗：草稿在弹窗里编辑，确认后才写进配置文档。 */
  const [addingProvider, setAddingProvider] = useState(false);
  const RefreshIcon = appIcons.refresh;
  const AddIcon = appIcons.add;
  const JsonIcon = appIcons.config;
  const draftRef = useRef<ConfigDraft | null>(null);

  // 只在新的定位请求到来时退出 JSON，保留尚未解析成功的编辑内容。
  useEffect(() => {
    if (jump && !jsonError) setJsonMode(false);
  }, [jump]);

  const issues = useMemo(() => (draft ? validateConfigDraft(draft) : []), [draft]);
  const errors = useMemo(() => issueMap(draft ?? {}), [draft]);

  const autoSave = useAutoSave<string, ConfigWebFilePayload>({
    save: writeConfigFile,
    onSaved: (payload, sent) => applySavedContent(payload.content, sent),
  });
  const { schedule, flush } = autoSave;
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  /**
   * 改动当场登记写盘。
   *
   * 不用 effect 兜：改完立刻切页面时，卸载和这次改动落在同一批更新里，被卸载的组件不会
   * 再跑 effect，那一批改动就没人登记了。校验没过（必填项缺、模型列表空）先不写——自动
   * 保存的前提是别把一份会让 CLI 起不来的配置落盘。
   */
  function scheduleIfSavable(next: ConfigDraft) {
    const text = serializeConfigDraft(next);
    if (text === savedJson) return;
    if (validateConfigDraft(next).length > 0) return;
    schedule(text);
  }

  /** 表单改动：draft 与 JSON 文本一起更新，两边永远是同一份内容。 */
  function applyDraft(next: ConfigDraft) {
    setDraft(next);
    setJsonText(serializeConfigDraft(next));
    setJsonError(null);
    scheduleIfSavable(next);
  }

  /** 弹窗确认后把新服务商写进草稿并展开它，否则用户只看到多了一行折起来的摘要。 */
  function submitNewProvider(provider: ProviderDraft) {
    const index = providerEntries(draft ?? {}).length;
    applyDraft(addProviderDraft(draft ?? {}, provider));
    setAddingProvider(false);
    // 保留用户已经展开的卡片，只把新的一项加进来
    setExpanded((prev) => new Set(prev).add(index));
  }

  /** 删除后索引会整体前移，展开这种按序号记录的本地状态要跟着挪。 */
  async function removeProvider(index: number) {
    if (!draft || providers.length < 2) return;
    const id = readProviderDraft(providers[index]).id;
    const confirmed = await confirmDialog({
      title: `删除服务商「${id.trim() || '未命名'}」？`,
      message:
        id && defaultModel.provider === id
          ? '默认模型正在使用这个服务商。删除后，须重新选择默认模型或恢复自动选择才能自动保存。'
          : '此服务商及其密钥、模型将从配置中删除，无法撤销。',
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    applyDraft(removeProviderDraft(draft, index));
    setExpanded((prev) => shiftIndexSet(prev, index));
  }

  /** 直接编辑 JSON：解析成功才回写 draft，失败只提示、保留原文。 */
  function applyJsonText(next: string) {
    setJsonText(next);
    const result = parseConfigDraft(next);
    if (!result.draft) {
      setJsonError(result.error);
      return;
    }
    setJsonError(null);
    setDraft(result.draft);
    scheduleIfSavable(result.draft);
  }

  function applyContent(content: string) {
    const result = parseConfigDraft(content);
    setDraft(result.draft);
    setJsonText(content);
    setJsonError(result.error);
    setSavedJson(result.draft ? serializeConfigDraft(result.draft) : content);
    // 磁盘上那份已经解析不了：直接摊开编辑器让人当场改，而不是留一张改不动的表单。
    if (result.error) setJsonMode(true);
  }

  /**
   * 写盘成功后同步 draft 与「已保存」基线。
   *
   * 不动 jsonText：用户在「直接编辑 JSON」里手上那份文本（缩进、空行）不该因为一次自动保存
   * 被重排、把光标顶走。期间又改过（sent 与当前草稿不一致）时整段跳过，别把新的输入盖回去。
   */
  function applySavedContent(content: string, sent: string) {
    const current = draftRef.current ?? {};
    if (serializeConfigDraft(current) !== sent) return;
    const result = parseConfigDraft(content);
    if (result.draft) {
      setDraft(result.draft);
      setSavedJson(serializeConfigDraft(result.draft));
      return;
    }
    setSavedJson(content);
  }

  async function load() {
    // 先保存待提交的编辑，再按存储中的配置重建表单。
    await flush();
    setLoading(true);
    setError(null);
    autoSave.clearError();
    try {
      const payload = await readConfigFile();
      setPath(payload.path ?? '');
      setSource(payload.source ?? null);
      applyContent(payload.content);
    } catch (loadError) {
      setError(formatError(loadError));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // 首次加载只看这一个入口；加载完成后 draft 才会出现。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const providers = draft ? providerEntries(draft) : [];
  const emptyForm = !jsonMode && !providers.length && (draft?.providers === undefined || Array.isArray(draft.providers));
  const defaultModel = readDefaultModelDraft(draft ?? {});
  const providerOptions = providers.map(readProviderDraft).filter((provider) => provider.id);
  const firstEnabled = providerOptions.find((provider) => !provider.disabled);
  const selectedDefaultProvider = providerOptions.find((provider) => provider.id === defaultModel.provider);
  const modelOptions = (selectedDefaultProvider?.models ?? []).map((model) => ({ value: model, label: model }));
  const providerSelectOptions = [
    { value: '', label: firstEnabled ? `自动 · ${firstEnabled.id}` : '自动选择' },
    ...providerOptions.filter((provider) => !provider.disabled).map((provider) => ({
      value: provider.id,
      label: provider.id,
    })),
    ...(selectedDefaultProvider?.disabled
      ? [{ value: selectedDefaultProvider.id, label: `${selectedDefaultProvider.id}（已禁用）`, disabled: true }]
      : []),
  ];

  /**
   * 页头位置行显示真实落点，而不是 `settings://config` 那个路由名。
   *
   * 云端给 URL、本机给 SQLite 路径，`PagePath` 会分别按「服务地址」和「长路径」两种方式
   * 收拢；完整说明（含 revision）放在悬浮提示里，页头只留一行。
   */
  const sourcePath = source
    ? source.kind === 'cloud'
      ? { value: source.url, title: `云端账号配置（Session Service）· revision ${source.revision}` }
      : { value: source.path, title: `本机 SQLite · revision ${source.revision}` }
    : undefined;

  const providerGroup = draft && (
    <SettingsGroup
      settingId="providers"
      title={
        <>
          服务商<span className="config-field-count">{providers.length}</span>
        </>
      }
      actions={
        <Button type="primary" icon={<AddIcon size={15} />} onClick={() => setAddingProvider(true)}>
          添加服务商
        </Button>
      }
    >
      {providers.length === 0 ? (
        <p className="settings-empty">添加服务商并填写模型，即可开始对话。</p>
      ) : (
        providers.map((raw, index) => (
          <ProviderEditor
            key={index}
            raw={raw}
            index={index}
            removable={providers.length > 1}
            errorFor={(field) => errors.get(`providers.${index}.${field}`)}
            hasError={
              errors.has(`providers.${index}`) || [...errors.keys()].some((key) => key.startsWith(`providers.${index}.`))
            }
            expanded={expanded.has(index)}
            onToggleExpanded={() =>
              setExpanded((prev) => {
                const next = new Set(prev);
                if (next.has(index)) next.delete(index);
                else next.add(index);
                return next;
              })
            }
            onChange={(next) => applyDraft(writeProviderDraft(draft, index, next))}
            onTest={testProvider}
            onRemove={() => removeProvider(index)}
          />
        ))
      )}
    </SettingsGroup>
  );

  return (
    <PageFrame
      title="配置"
      description="管理服务商和新会话使用的模型"
      path={sourcePath ?? (path || undefined)}
      actions={
        <div className="toolbar">
          <SaveStatus saving={autoSave.saving} saved={autoSave.status === 'saved'} />
          <Button
            icon={<JsonIcon size={15} />}
            onClick={() => {
              setAddingProvider(false);
              setJsonMode((prev) => !prev);
            }}
          >
            {jsonMode ? '返回表单' : '编辑 JSON'}
          </Button>
          <Button icon={<RefreshIcon size={15} />} onClick={() => void load()} loading={loading}>
            重新加载
          </Button>
        </div>
      }
    >
      <div className={`config-page${jsonMode ? ' is-json' : ''}`}>
        {error ? <Alert message={error} /> : null}
        {autoSave.error ? <Alert message={autoSave.error} /> : null}
        {jsonError ? (
          <div data-setting-error tabIndex={-1}>
            <Alert message={`JSON 无法解析，改好之前不会写盘：${jsonError}`} />
          </div>
        ) : null}
        {issues.length > 0 && !(emptyForm && issues.length === 1 && issues[0].key === 'providers') ? (
          <Alert message={`还有 ${issues.length} 处需要修正：${issues[0].message}`} />
        ) : null}
        {loading && !draft ? (
          <div className="page-loading">正在加载配置…</div>
        ) : jsonMode ? (
          <div className="config-page-body config-page-body-json">
            <div className="editor-host config-json-host">
              <TextEditor value={jsonText} language="json" onChange={applyJsonText} />
            </div>
          </div>
        ) : !draft ? null : (
          <div className="config-page-body config-model-form">
            {providers.length === 0 ? providerGroup : null}
            <SettingsGroup
              title="新会话默认模型"
              actions={
                draft.defaultModel !== undefined && (
                  <Button
                    size="mini"
                    title="使用第一个启用服务商的首个模型和模型默认 Effort"
                    onClick={() => applyDraft(writeDefaultModelDraft(draft, { provider: '', model: '', effort: '' }))}
                  >
                    恢复自动选择
                  </Button>
                )
              }
            >
              {errors.get('defaultModel') ? <Alert message={errors.get('defaultModel')!} /> : null}
              <div className="config-model-fields">
                <SettingRow label="服务商" htmlFor="default-model-provider" error={errors.get('defaultModel.provider')}>
                  <Select
                    id="default-model-provider"
                    disabled={!firstEnabled && draft.defaultModel === undefined}
                    value={defaultModel.provider}
                    options={providerSelectOptions}
                    renderFormat={() =>
                      providerSelectOptions.find((option) => option.value === defaultModel.provider)?.label ??
                      `${defaultModel.provider}（已不存在）`
                    }
                    error={errors.has('defaultModel.provider')}
                    aria-label="默认服务商"
                    onChange={(provider) => {
                      const selected = providerOptions.find((option) => option.id === provider);
                      applyDraft(
                        writeDefaultModelDraft(draft, { provider, model: selected?.models[0] ?? '', effort: '' }),
                      );
                    }}
                  />
                </SettingRow>
                <SettingRow
                  label="模型"
                  htmlFor="default-model-name"
                  error={errors.get('defaultModel.model')}
                >
                  <Select
                    id="default-model-name"
                    value={defaultModel.model || undefined}
                    options={modelOptions}
                    disabled={!defaultModel.provider || modelOptions.length === 0 || Boolean(selectedDefaultProvider?.disabled)}
                    placeholder={
                      defaultModel.provider ? '暂无可选模型' : firstEnabled?.models[0] ?? '请先配置服务商和模型'
                    }
                    renderFormat={() =>
                      modelOptions.find((option) => option.value === defaultModel.model)?.label ??
                      `${defaultModel.model}（已不存在）`
                    }
                    error={errors.has('defaultModel.model')}
                    aria-label="默认模型"
                    showSearch
                    filterOption={(query, option) =>
                      filterSelectOptions([{ value: String((option.props as { value: unknown }).value) }], query).length >
                      0
                    }
                    onChange={(model) => applyDraft(writeDefaultModelDraft(draft, { ...defaultModel, model }))}
                  />
                </SettingRow>
                <SettingRow
                  label="Effort（可选）"
                  htmlFor="default-model-effort"
                  error={errors.get('defaultModel.effort')}
                >
                  <Input
                    id="default-model-effort"
                    error={errors.has('defaultModel.effort')}
                    value={defaultModel.effort}
                    disabled={!defaultModel.provider}
                    spellCheck={false}
                    placeholder="使用模型默认值"
                    aria-invalid={errors.has('defaultModel.effort')}
                    onChange={(effort) => applyDraft(writeDefaultModelDraft(draft, { ...defaultModel, effort }))}
                  />
                </SettingRow>
              </div>
            </SettingsGroup>
            {providers.length > 0 ? providerGroup : null}
          </div>
        )}
        {!jsonMode && addingProvider && draft ? (
          <AddProviderDialog
            draft={draft}
            onCancel={() => setAddingProvider(false)}
            onSubmit={submitNewProvider}
          />
        ) : null}
      </div>
    </PageFrame>
  );
}

/** 删掉第 removed 项后，把记录序号的状态整体前移，超过末尾的直接丢弃。 */
function shiftIndexSet(source: ReadonlySet<number>, removed: number): ReadonlySet<number> {
  const next = new Set<number>();
  for (const index of source) {
    if (index < removed) next.add(index);
    else if (index > removed) next.add(index - 1);
  }
  return next;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
