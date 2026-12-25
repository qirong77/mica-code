import { useState } from 'react';
import { Checkbox, Switch } from './Ui.js';
import { ArcoAction } from './ArcoSettings.js';
import { CAPABILITY_LABELS as L } from '../labels.js';
import { clickCameFromTextSelection } from '../textSelection.js';
import { SessionTabs } from './SessionTabs.js';
import { buildCapabilitySections } from '../capabilityGroups.js';
import type { CapabilityGroupRef } from '../capabilityGroups.js';

/** 列表只认 key 与 label；`disabledKey` 之类由宿主各自保留在定义里。 */
export type CapabilityGroupDef = { key: string; label: string; disabledKey?: unknown };

/** 入参摘要：详情里逐条列出，免得工具看起来「什么都没有」。 */
export type CapabilityParameter = {
  name: string;
  type: string;
  required: boolean;
  description: string;
};

export type CapabilityItem = {
  name: string;
  displayName?: string;
  description: string;
  /** 所属分组；没有分组的项（技能、MCP 服务器）单独成行。 */
  group?: CapabilityGroupRef | null;
  /** 工具是否只读。 */
  readOnly?: boolean;
  /** 工具入参；skills / MCP server 没有。 */
  parameters?: CapabilityParameter[];
  /** 注册该能力的插件；没有插件归属时省略。 */
  pluginId?: string;
  sourceLabel?: string;
  inputSchema?: unknown;
};

/**
 * 能力列表：页签 + 计数行 + 「名称 / 描述 / 来源 / 开关」。
 *
 * **设置页与会话弹窗共用这一份**——两处列的是同一批工具、技能与 MCP 服务，只是默认值
 * 与会话开关的数据源不同。之前各写一套，于是页签形态、列宽、能否点开详情全对不上。
 * 数据与落点由宿主决定，这里只管形态。
 *
 * 多项工具按目录给的 `group` 分块：组头是整组开关（`onToggleGroup`），组内只展示工具信息。
 * 只有一项的组直接平铺，和没有分组的技能、MCP 服务器一样显示名称、描述和开关。
 *
 * 只有滑块改启用状态；整行点击留给「打开详情」，避免点名字误关工具。
 */
export function CapabilityList({
  groups,
  group,
  onGroupChange,
  counts,
  items,
  countLabel,
  status = null,
  isEnabled,
  disabled = false,
  onToggle,
  onToggleGroup = null,
  onOpenDetail = null,
  showTabs = true,
}: {
  groups: CapabilityGroupDef[];
  group: string;
  onGroupChange(key: string): void;
  /** 每个页签角标上的 `启用/总数`。 */
  counts: Record<string, string>;
  items: CapabilityItem[];
  /** 计数行文案，例如 `24/24 启用`；由宿主决定说「默认启用」还是「启用」。 */
  countLabel: string;
  /** 计数行里的状态说明（保存中、已保存之类）。 */
  status?: string | null;
  isEnabled(name: string): boolean;
  disabled?: boolean;
  onToggle(name: string, enabled: boolean): void;
  /** 整组开关：`names` 是组内全部成员。不给时组头只显示，不可点。 */
  onToggleGroup?: ((names: string[], enabled: boolean) => void) | null;
  onOpenDetail?: ((item: CapabilityItem) => void) | null;
  showTabs?: boolean;
}) {
  const [filteredGroup, setFilteredGroup] = useState<string | null>(null);
  const onlyDisabled = filteredGroup === group;
  // 先用完整目录分组。筛选只影响展示，不改变整组开关的成员、状态或计数。
  const sections = buildCapabilitySections(items, isEnabled);
  const disabledCount = items.length - sections.reduce((count, section) => count + section.enabledCount, 0);

  const renderRow = (item: CapabilityItem, grouped = false) => {
    const enabled = isEnabled(item.name);
    if (onlyDisabled && enabled) return null;
    const source = capabilitySourceLabel(item);
    const sourceLabel = grouped && source === `插件 ${item.group?.label}` ? null : source;
    const info = (
      <>
        <span className="capability-name" title={item.displayName ? `${item.displayName} · ${item.name}` : item.name}>
          {item.displayName ?? item.name}
          {item.displayName ? <code className="capability-technical-name">{item.name}</code> : null}
        </span>
        <span className="capability-description" title={item.description || undefined}>
          {item.description || '—'}
        </span>
        {sourceLabel ? <span className="capability-source" title={sourceLabel}>{sourceLabel}</span> : null}
      </>
    );
    return (
      <li key={item.name} className={`capability-row${enabled ? '' : ' is-off'}`}>
        {onOpenDetail ? (
          <ArcoAction
            className="capability-info mica-arco-row"
            aria-label={`查看 ${item.displayName ?? item.name} 详情`}
            aria-haspopup="dialog"
            onClick={(event) => {
              if (!clickCameFromTextSelection(event)) onOpenDetail(item);
            }}
          >
            {info}
          </ArcoAction>
        ) : (
          <span className="capability-info">{info}</span>
        )}
        {!grouped ? (
          <Switch
            id={`capability-${group}-${item.name}`}
            checked={enabled}
            label={item.name}
            disabled={disabled}
            onChange={(checked) => onToggle(item.name, checked)}
          />
        ) : !enabled ? (
          <span className="capability-off-label">关闭</span>
        ) : null}
      </li>
    );
  };

  return (
    <div className="capability-list-block">
      {showTabs ? (
        <SessionTabs ariaLabel="能力分类" tabs={groups} value={group} counts={counts} onChange={onGroupChange} />
      ) : null}

      <div className="capability-toolbar">
        <span className="capability-count">
          {countLabel}
          {status ? <span className="capability-status">{status}</span> : null}
        </span>
        <Checkbox
          size="compact"
          label={`${L.onlyDisabled} (${disabledCount})`}
          checked={onlyDisabled}
          disabled={!onlyDisabled && disabledCount === 0}
          onChange={(checked) => setFilteredGroup(checked ? group : null)}
        />
      </div>

      <ul className="capability-list">
        {onlyDisabled && disabledCount === 0 ? (
          <li className="capability-empty" role="status">{L.noneDisabled}</li>
        ) : items.length === 0 ? (
          <li className="capability-empty">暂无可用项</li>
        ) : null}
        {sections.map((section) => {
          if (onlyDisabled && section.state === 'all') return null;
          if (section.key === null || section.items.length === 1) {
            const item = section.items[0];
            return item ? renderRow(item) : null;
          }
          return (
            <li className="capability-group" key={`capability-group-${group}-${section.key}`}>
              <div
                className={`capability-group-head${disabled ? ' is-disabled' : ''}`}
                title={`${section.label}：${section.enabledCount}/${section.items.length} 启用`}
              >
                <span className="capability-group-label" title={section.label ?? section.key}>{section.label}</span>
                <span className="capability-group-count">
                  {section.enabledCount}/{section.items.length}
                  {section.state === 'partial' ? ' · 部分启用' : ''}
                </span>
                <Switch
                  id={`capability-group-${group}-${section.key}`}
                  checked={section.state === 'all'}
                  label={`${section.label ?? section.key}（整组）`}
                  disabled={disabled || !onToggleGroup}
                  onChange={(checked) => onToggleGroup?.(section.items.map((item) => item.name), checked)}
                />
              </div>
              <ul className="capability-group-items">{section.items.map((item) => renderRow(item, true))}</ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * 入参列表：名称 / 类型（必填标记）/ 说明。
 *
 * 设置页与桌面端会话弹窗共用，两边只负责把 `parameters` 递进来。没有入参时整块不渲染，
 * 不显示一个空的「入参」标题。
 */
export function CapabilityParameters({
  parameters,
  label = '入参',
}: {
  parameters?: CapabilityParameter[] | null;
  label?: string;
}) {
  if (!parameters?.length) return null;
  return (
    <div className="capability-params-block">
      <span className="capability-detail-label">{label}</span>
      <ul className="capability-params">
        {parameters.map((parameter) => (
          <li className="capability-param" key={parameter.name}>
            <code className="capability-param-name" title={parameter.name}>
              {parameter.name}
            </code>
            <span className="capability-param-type" title={parameter.type}>
              {parameter.type}
              {parameter.required ? <span className="capability-param-required">必填</span> : null}
            </span>
            <span
              className={`capability-param-desc${parameter.description ? '' : ' is-empty'}`}
              title={parameter.description || undefined}
            >
              {parameter.description || '无说明'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function capabilitySourceLabel(item: CapabilityItem): string | null {
  if (item.sourceLabel) return item.sourceLabel;
  const pluginId =
    item.pluginId ?? (item.group?.key.startsWith('plugin:') ? item.group.key.slice('plugin:'.length) : null);
  if (!pluginId) return null;
  return `插件 ${item.group?.label?.trim() || pluginId}`;
}
