import { useEffect, useId, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import type { ConfigWebSection } from '../../src/shared/types.js';
import { Input } from '../components/ArcoSettings.js';
import { appIcons } from '../icons.js';
import { SETTINGS_LABELS as L } from '../labels.js';
import { searchSettings, type SettingResult } from '../settingsSearch.js';
import { clickCameFromTextSelection, refocusPickerInputOnKeyDown } from '../textSelection.js';

export function SettingsSearch({
  entries,
  onSelect,
  children,
}: {
  entries: { key: ConfigWebSection; label: string }[];
  onSelect(result: SettingResult): void;
  children: ReactNode;
}) {
  const SearchIcon = appIcons.search;
  const input = useRef<ComponentRef<typeof Input>>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const searching = Boolean(query.trim());
  const results = searchSettings(
    query,
    entries.map((entry) => entry.key),
  );
  const selected = Math.min(active, results.length - 1);

  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f') return;
      const field = input.current?.dom;
      if (!field || document.querySelector('[data-mica-config-modal]')) return;
      if (event.target instanceof Element && event.target !== document.body) {
        if (!field.closest('.app-shell')?.contains(event.target)) return;
        if (event.target.closest('.monaco-editor, [role="dialog"]')) return;
      }
      event.preventDefault();
      field.focus();
      field.select();
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);

  useEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, query]);

  // 结果行上拖选过之后焦点停在行上：下一次键入时才还给搜索框（松手时 focus 会清掉选区）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (refocusPickerInputOnKeyDown(event, input.current?.dom ?? null, list.current)) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function updateQuery(value: string) {
    setQuery(value);
    setActive(0);
  }

  function choose(result: SettingResult) {
    updateQuery('');
    onSelect(result);
  }

  return (
    <>
      <Input
        ref={input}
        className="settings-search"
        prefix={<SearchIcon size={14} aria-hidden="true" />}
        allowClear
        value={query}
        role="combobox"
        aria-label={L.search}
        aria-keyshortcuts="Control+f Meta+f"
        aria-autocomplete="list"
        aria-expanded={searching}
        aria-controls={searching ? listId : undefined}
        aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
        placeholder={L.search}
        spellCheck={false}
        autoComplete="off"
        enterKeyHint="search"
        onChange={updateQuery}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
          if (event.key === 'Escape' && query) updateQuery('');
          else if (results.length && event.key === 'Enter') choose(results[selected]);
          else if (results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive((selected + step + results.length) % results.length);
          } else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      />
      {searching ? (
        <div className="settings-results">
          <div className="settings-result-status" role="status">
            {results.length ? `${results.length} settings` : L.noResults}
          </div>
          <div
            id={listId}
            ref={list}
            role="listbox"
            aria-label={L.results}
            className="settings-result-list"
          >
            {results.map((result, index) => {
              const Icon = appIcons[result.section];
              return (
                <button
                  key={`${result.section}-${result.label}`}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === selected}
                  className="nav-item settings-result"
                  onClick={(event) => {
                    // 结果名可拖选复制，松手不跳转。
                    if (clickCameFromTextSelection(event)) return;
                    choose(result);
                  }}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span className="nav-label" title={result.label}>
                    {result.label}
                  </span>
                  <span className="settings-result-section">
                    {entries.find((entry) => entry.key === result.section)?.label}
                  </span>
                </button>
              );
            })}
          </div>
          {!results.length && <div className="settings-result-hint">{L.retry}</div>}
        </div>
      ) : (
        children
      )}
      <div className="sidebar-foot">
        {!searching && <span className="sidebar-foot-dot" aria-hidden="true" />}
        <span>{searching ? '↑ ↓ 选择 · Enter 定位 · Esc 清空' : '改动会自动保存'}</span>
      </div>
    </>
  );
}
