import { useState } from 'react';
import { appIcons } from '../icons.js';
import { Button } from './Ui.js';
import { Input } from './ArcoSettings.js';
import type { KeyValue } from '../keyValueDraft.js';

/**
 * 「名称 → 值」列表：已有行直接改，底部一行是新增。
 *
 * 新增走一个独立的输入对，而不是在列表里留一行空的：空名称的行没法落盘（会写成一个空键），
 * 中途离开还会把它留在界面上。MCP 的环境变量与请求头、服务商的请求头共用这一个控件。
 */
export function KeyValueRows({
  entries,
  namePlaceholder,
  valuePlaceholder,
  addLabel,
  disabled = false,
  errorFor,
  onChange,
}: {
  entries: readonly KeyValue[];
  namePlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  disabled?: boolean;
  /** 某一行自己的错误（按下标），标在那一行的输入框上。 */
  errorFor?(index: number): string | undefined;
  onChange(next: KeyValue[]): void;
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const CloseIcon = appIcons.close;
  const trimmed = name.trim();
  const duplicated = trimmed.length > 0 && entries.some((entry) => entry.key.trim() === trimmed);

  function patchEntry(index: number, next: Partial<KeyValue>) {
    onChange(entries.map((entry, current) => (current === index ? { ...entry, ...next } : entry)));
  }

  function addEntry() {
    if (!trimmed || duplicated) return;
    onChange([...entries, { key: trimmed, value }]);
    setName('');
    setValue('');
  }

  return (
    <div className="kv">
      {entries.length > 0 ? (
        <div className="kv-rows">
          {entries.map((entry, index) => (
            // 按下标做 key：名称输入框里改字时，用名称拼接会让这一行重建、光标跳出输入框。
            <div className="kv-row" key={index}>
              <Input
                className="kv-input"
                value={entry.key}
                disabled={disabled}
                spellCheck={false}
                placeholder="名称"
                status={errorFor?.(index) ? 'error' : undefined}
                aria-label={`第 ${index + 1} 行名称`}
                aria-invalid={Boolean(errorFor?.(index))}
                onChange={(key) => patchEntry(index, { key })}
              />
              <Input
                className="kv-input"
                value={entry.value}
                disabled={disabled}
                spellCheck={false}
                placeholder="值"
                aria-label={`${entry.key || `第 ${index + 1} 行`} 的值`}
                onChange={(next) => patchEntry(index, { value: next })}
              />
              <Button
                disabled={disabled}
                icon={<CloseIcon size={13} />}
                title={`移除 ${entry.key || `第 ${index + 1} 行`}`}
                ariaLabel={`移除 ${entry.key || `第 ${index + 1} 行`}`}
                onClick={() => onChange(entries.filter((_, current) => current !== index))}
              />
            </div>
          ))}
        </div>
      ) : null}

      <form
        className="kv-row"
        onSubmit={(event) => {
          event.preventDefault();
          addEntry();
        }}
      >
        <Input
          className="kv-input"
          value={name}
          disabled={disabled}
          spellCheck={false}
          placeholder={namePlaceholder}
          aria-label={`${addLabel}：名称`}
          onChange={setName}
        />
        <Input
          className="kv-input"
          value={value}
          disabled={disabled}
          spellCheck={false}
          placeholder={valuePlaceholder}
          aria-label={`${addLabel}：值`}
          onChange={setValue}
        />
        <Button disabled={disabled || !trimmed || duplicated} title={addLabel} onClick={addEntry}>
          添加
        </Button>
      </form>
      {duplicated ? <span className="kv-hint">已有同名的一行，改那一行即可。</span> : null}
    </div>
  );
}
