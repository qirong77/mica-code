import type { KeyboardEvent } from 'react';
import { ArcoAction } from './ArcoSettings.js';
import { SelectionRail } from './SelectionRail.js';

/** 只负责导航；会话详情按需挂载页面内容，原始 JSON 打开时保留上一次的键盘落点。 */
export function SessionTabs<Key extends string>({
  tabs,
  value,
  focusKey = value,
  counts,
  onChange,
  ariaLabel,
  panelId,
  className = '',
}: {
  tabs: readonly { key: Key; label: string }[];
  value: Key;
  focusKey?: Key;
  counts?: Partial<Record<Key, string | number>>;
  onChange(key: Key): void;
  ariaLabel: string;
  panelId?: string;
  className?: string;
}) {
  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    onChange(tabs[next]!.key);
    // 选中指示器只滚动自身横向轨道，焦点切换不要把外层正文带走。
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus({ preventScroll: true });
  }

  return (
    <div className={`session-tabs ${className}`.trim()} role="tablist" aria-label={ariaLabel}>
      {tabs.map(({ key, label }, index) => (
        <ArcoAction
          key={key}
          role="tab"
          data-tab-key={key}
          id={panelId ? `${panelId}-${key}` : undefined}
          aria-controls={panelId}
          aria-selected={value === key}
          tabIndex={focusKey === key ? 0 : -1}
          className={`session-tab${value === key ? ' session-tab-active' : ''}`}
          onClick={() => onChange(key)}
          onKeyDown={(event) => onTabKeyDown(event, index)}
        >
          {label}
          {counts?.[key] != null && <span className="session-tab-count">{counts[key]}</span>}
        </ArcoAction>
      ))}
      <SelectionRail value={value} />
    </div>
  );
}
