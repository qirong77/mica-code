import { useId, useRef, useState, type ComponentRef } from 'react';
import { appIcons } from '../icons.js';
import { providerProtocolLabel, SETTINGS_LABELS } from '../labels.js';
import {
  PROVIDER_PROTOCOL_VALUES,
  newProviderDraft,
  providerEntries,
  readProviderDraft,
  type ConfigDraft,
  type ProviderDraft,
} from '../configDraft.js';
import { SettingRow } from './Ui.js';
import { Button, Input, Select, Tag } from './ArcoSettings.js';
import { SecretInput } from './SecretInput.js';
import { Modal } from './Modal.js';

type AddProviderDialogProps = {
  draft: ConfigDraft;
  onCancel(): void;
  onSubmit(provider: ProviderDraft): void;
};

/**
 * 「添加服务商」弹窗。
 *
 * 服务的是一件事：把一套新配置完整地填好、校验通过再写进配置文档。已有的服务商仍在
 * 页面上原地展开编辑，这里只负责新增——草稿留在弹窗里，取消不会在列表里留下一行空壳。
 */
export function AddProviderDialog({ draft, onCancel, onSubmit }: AddProviderDialogProps) {
  const formId = useId();
  const [fields, setFields] = useState<ProviderDraft>(() => newProviderDraft(draft));
  const [modelInput, setModelInput] = useState('');
  const [attempted, setAttempted] = useState(false);
  const nameInput = useRef<ComponentRef<typeof Input>>(null);
  const baseInput = useRef<ComponentRef<typeof Input>>(null);
  const AddIcon = appIcons.add;

  const existingIds = new Set(
    providerEntries(draft)
      .map((raw) => readProviderDraft(raw).id.trim())
      .filter(Boolean),
  );
  const id = fields.id.trim();
  const apiBase = fields.apiBase.trim();
  const errors = {
    id: !id ? '名称不能为空' : existingIds.has(id) ? `已有名为 ${id} 的服务商` : '',
    apiBase: apiBase ? '' : 'API Base 不能为空',
  };
  const invalid = Boolean(errors.id || errors.apiBase);

  function patch(next: Partial<ProviderDraft>) {
    setFields((current) => ({ ...current, ...next }));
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

  function submit() {
    setAttempted(true);
    if (invalid) {
      (errors.id ? nameInput : baseInput).current?.focus();
      return;
    }
    onSubmit({ ...fields, id, apiBase });
  }

  return (
    <Modal title="添加服务商" onClose={onCancel}>
      <div className="dialog-form add-provider-form">
        <SettingRow
          label="名称"
          htmlFor={`${formId}-name`}
          required
          hint="会话里按这个名字引用"
          error={attempted ? errors.id : undefined}
        >
          <Input
            id={`${formId}-name`}
            ref={nameInput}
            error={Boolean(attempted && errors.id)}
            value={fields.id}
            spellCheck={false}
            placeholder="例如 deepseek"
            aria-label="新服务商名称"
            autoFocus
            onChange={(next) => patch({ id: next })}
          />
        </SettingRow>

        <SettingRow label="API Base" htmlFor={`${formId}-base`} required error={attempted ? errors.apiBase : undefined}>
          <Input
            id={`${formId}-base`}
            ref={baseInput}
            error={Boolean(attempted && errors.apiBase)}
            value={fields.apiBase}
            spellCheck={false}
            placeholder="https://api.example.com"
            aria-label="新服务商 API Base"
            aria-invalid={Boolean(attempted && errors.apiBase)}
            onChange={(next) => patch({ apiBase: next })}
          />
        </SettingRow>

        <SettingRow label="API Key" htmlFor={`${formId}-key`} hint="留空表示不需要鉴权">
          <SecretInput
            id={`${formId}-key`}
            value={fields.apiKey}
            placeholder="sk-…"
            ariaLabel="新服务商 API Key"
            onChange={(next) => patch({ apiKey: next })}
          />
        </SettingRow>

        <SettingRow label="协议">
          <Select
            value={fields.protocol}
            options={PROVIDER_PROTOCOL_VALUES.map((value) => ({ value, label: providerProtocolLabel(value) }))}
            aria-label="新服务商协议"
            renderFormat={() => providerProtocolLabel(fields.protocol)}
            onChange={(protocol) => patch({ protocol })}
          />
        </SettingRow>

        <SettingRow
          htmlFor={`${formId}-model`}
          hint={fields.models.length === 0 ? SETTINGS_LABELS.modelHint : undefined}
          label={
            <>
              模型
              {fields.models.length > 0 ? <span className="config-field-count">{fields.models.length}</span> : null}
            </>
          }
        >
          {fields.models.length > 0 && (
            <div className="config-chip-list">
              {fields.models.map((model) => (
                <Tag
                  key={model}
                  title={model}
                  bordered
                  closable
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
              id={`${formId}-model`}
              value={modelInput}
              spellCheck={false}
              placeholder={SETTINGS_LABELS.modelPlaceholder}
              aria-label="新服务商新增模型"
              onChange={setModelInput}
            />
            <Button disabled={!modelInput.trim()} onClick={addModel}>
              添加
            </Button>
          </form>
        </SettingRow>

        <div className="dialog-actions">
          <Button onClick={onCancel}>取消</Button>
          <Button type="primary" icon={<AddIcon size={15} />} onClick={submit}>
            添加服务商
          </Button>
        </div>
      </div>
    </Modal>
  );
}
