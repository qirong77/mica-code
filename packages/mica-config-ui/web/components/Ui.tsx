import { useEffect, useId, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import ArcoAlert from '@arco-design/web-react/es/Alert';
import ArcoButton from '@arco-design/web-react/es/Button';
import ArcoCheckbox from '@arco-design/web-react/es/Checkbox';
import Collapse from '@arco-design/web-react/es/Collapse';
import ArcoEmpty from '@arco-design/web-react/es/Empty';
import Radio from '@arco-design/web-react/es/Radio';
import ArcoSwitch from '@arco-design/web-react/es/Switch';
import ArcoTag from '@arco-design/web-react/es/Tag';
import { appIcons } from '../icons.js';
import { SETTINGS_LABELS } from '../labels.js';
import { ArcoAction, ArcoPopover } from './ArcoSettings.js';
import '../arco-settings.css';

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'onMouseDown' | 'children'> & {
  children?: ReactNode;
  icon?: ReactNode;
  loading?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  autoFocus?: boolean;
  /**
   * 按钮统一两种形态：`accent` 是主按钮（主题强调色实心底，浅色主题即蓝底白字），用于
   * 对话框与页面的主操作；其余（`default` / `ghost` / `primary`）都是次按钮——淡色底 +
   * 1px 边框，`danger` / `danger-ghost` 是红色语义的次按钮（淡红底 + 红字）。
   * `ghost` / `danger-ghost` 不再是无框纯文字：所有按钮都有边框和背景色。
   */
  variant?: 'primary' | 'accent' | 'danger' | 'default' | 'ghost' | 'danger-ghost';
  /** `compact` 使用 Arco mini（24px 高、12px 字）；默认 small（28px 高、14px 字）。 */
  size?: 'default' | 'compact';
  /** 撑满一行：列表里的「加载更早」这类整行按钮。 */
  fullWidth?: boolean;
  title?: string;
  ariaLabel?: string;
  /** 富文本工具栏：`mousedown` 里 `preventDefault()` 保住编辑器选区，命令仍走 `onClick`。 */
  onMouseDown?(event: { preventDefault(): void }): void;
  onClick(): void;
};

export function Button({
  children,
  icon,
  loading = false,
  disabled = false,
  pressed,
  autoFocus = false,
  variant = 'default',
  size = 'default',
  fullWidth = false,
  title,
  ariaLabel,
  onMouseDown,
  onClick,
  className,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <ArcoButton
      {...props}
      className={`ui-button${children ? '' : ' ui-button-icon-only'}${
        loading ? ' ui-button-loading' : ''
      }${size === 'compact' ? ' ui-button-compact' : ''}${fullWidth ? ' ui-button-full' : ''}${className ? ` ${className}` : ''}`}
      htmlType={type}
      type={variant === 'accent' ? 'primary' : 'secondary'}
      status={variant === 'danger' || variant === 'danger-ghost' ? 'danger' : 'default'}
      size={size === 'compact' ? 'mini' : 'small'}
      long={fullWidth}
      loading={loading}
      icon={
        icon ? (
          <span className="ui-button-icon" aria-hidden="true">
            {icon}
          </span>
        ) : undefined
      }
      title={title}
      aria-label={ariaLabel ?? props['aria-label'] ?? (!children ? title : undefined)}
      aria-busy={loading || props['aria-busy']}
      disabled={loading || disabled}
      aria-pressed={pressed ?? props['aria-pressed']}
      autoFocus={autoFocus}
      onMouseDown={onMouseDown}
      onClick={onClick}
    >
      {children}
    </ArcoButton>
  );
}

/**
 * 分段选择：一组互斥选项（认证方式、协议这类），视觉上就是一条 TAB。
 *
 * 为什么不用原生 `<select>`：它的字体与内边距跟旁边的输入框对不齐，一行里会矮一截；
 * 选项少（2–4 个）时把所有取值摆在明面上点一次就到，比展开再选少一次交互。
 * 插件面板与设置页共用 Arco Radio.Group。
 */
export function Segmented({
  value,
  options,
  onChange,
  ariaLabel,
  id,
  disabled = false,
  size = 'default',
  variant = 'segmented',
}: {
  value: string;
  options: { value: string; label: ReactNode }[];
  onChange(next: string): void;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  /** `compact` 与 `Button` / `SelectMenu` / `DateField` 的紧凑尺寸等高（24px）。 */
  size?: 'default' | 'compact';
  /** 同一套单选语义：紧凑分段、普通单选或带图文的选项卡。 */
  variant?: 'segmented' | 'radio' | 'cards';
}) {
  const name = useId();
  return (
    <div
      className={`config-segmented${size === 'compact' ? ' is-compact' : ''}`}
      role="group"
      aria-label={ariaLabel}
      data-variant={variant}
      id={id}
    >
      <Radio.Group
        type={variant === 'segmented' ? 'button' : 'radio'}
        size={size === 'compact' ? 'mini' : 'small'}
        name={name}
        value={value}
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}

/** 页面级提示。默认按错误处理；「能继续用但要知道」的情况用 warning。 */
export function Alert({
  message,
  type = 'error',
  action,
  className,
  compact = false,
}: {
  message: string;
  type?: 'error' | 'warning' | 'info';
  action?: ReactNode;
  className?: string;
  /** 浮窗内与列表相邻的提示条，不留页面段落的下边距。 */
  compact?: boolean;
}) {
  return (
    <ArcoAlert
      className={className ? `ui-alert ${className}` : 'ui-alert'}
      type={type}
      content={message}
      action={action}
      role="alert"
      style={compact ? { flex: 'none', marginBottom: 0, overflowWrap: 'anywhere' } : undefined}
    />
  );
}

/** 自动保存的状态角标：只在写盘中和刚写完这两个瞬间出现，平时不占位。 */
export function SaveStatus({ saving, saved }: { saving: boolean; saved: boolean }) {
  if (saving) return <span className="save-status save-status-pending">保存中…</span>;
  if (saved) return <span className="save-status">已保存</span>;
  return null;
}

type SwitchProps = {
  checked: boolean;
  id?: string;
  label: string;
  disabled?: boolean;
  onChange(checked: boolean): void;
};

/** 标签由调用方提供，控件使用 Arco 默认的小尺寸。 */
export function Switch({ checked, id, label, onChange, disabled = false }: SwitchProps) {
  return (
    <ArcoSwitch
      className="ui-switch"
      id={id}
      size="small"
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onChange={onChange}
    />
  );
}

type EmptyProps = {
  /** 一句话说明「这里什么都没有」。 */
  title?: string;
  description: string;
  /** 补充说明（操作提示这类第二段）：比正文小一档。 */
  hint?: string;
  /** 空态下的动作，通常是 1～2 个 `Button`。 */
  children?: ReactNode;
};

export function Empty({ title, description, hint, children }: EmptyProps) {
  return (
    <div className="ui-empty-wrap">
      <ArcoEmpty
        className="ui-empty"
        description={
          <>
            {title ? <p className="ui-empty-title">{title}</p> : null}
            <p className="ui-empty-description">{description}</p>
            {hint ? <p className="ui-empty-hint">{hint}</p> : null}
            {children ? <div className="ui-empty-actions">{children}</div> : null}
          </>
        }
      />
    </div>
  );
}

type CheckboxProps = {
  checked: boolean;
  /** 部分选中（父级目录里只有一部分文件勾上）。 */
  mixed?: boolean;
  label: string;
  title?: string;
  disabled?: boolean;
  size?: 'default' | 'compact';
  onChange(next: boolean): void;
};

/** 勾选框用于清单选中，Switch 只用于启停能力。 */
export function Checkbox({
  checked,
  mixed = false,
  label,
  title,
  disabled = false,
  size = 'default',
  onChange,
}: CheckboxProps) {
  const ref = useRef<HTMLLabelElement | null>(null);
  useEffect(() => {
    // Arco exposes its label ref but does not set the native mixed state or input label.
    const input = ref.current?.querySelector('input');
    if (input) {
      input.indeterminate = mixed;
      input.setAttribute('aria-label', label);
    }
  }, [mixed, label]);
  return (
    <ArcoCheckbox
      ref={ref}
      className={`ui-checkbox${size === 'compact' ? ' is-compact' : ''}`}
      checked={checked}
      indeterminate={mixed}
      disabled={disabled}
      title={title ?? label}
      onChange={onChange}
    >
      <span className="ui-checkbox-label">{label}</span>
    </ArcoCheckbox>
  );
}

/**
 * 左列表右详情的双栏：整个页面只有这一块面，两栏之间只有一条分隔线。
 *
 * 会话和插件都是「先选一条、再看它」的结构。以前是「上方一个选择器卡片 + 下方内容卡片」，
 * 选择器本身占掉一整行高度，内容区却挤在下面滚动——两栏把竖排空间还给了正文。
 */
export function SplitView({ rail, children }: { rail: ReactNode; children: ReactNode }) {
  return (
    <div className="split-view">
      <aside className="split-rail">{rail}</aside>
      <section className="split-main">{children}</section>
    </div>
  );
}

export function Tag({
  children,
  tone = 'default',
  dot = false,
}: {
  children: ReactNode;
  /** `amber` 是「需要注意但没坏」（待配置、有偏离），与 `red` 的「出错了」分开。 */
  tone?: 'default' | 'green' | 'red' | 'blue' | 'amber';
  dot?: boolean;
}) {
  return (
    <ArcoTag
      className="ui-tag"
      size="small"
      color={tone === 'default' ? undefined : tone === 'amber' ? 'gold' : tone}
      icon={dot ? <span className="ui-tag-dot" aria-hidden="true" /> : undefined}
    >
      {children}
    </ArcoTag>
  );
}

type CollapsiblePanelProps = {
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
};

export function CollapsiblePanel({ title, subtitle, meta, children, defaultOpen = false }: CollapsiblePanelProps) {
  const ChevronIcon = appIcons.chevronRight;
  return (
    <Collapse className="collapsible-card" defaultActiveKey={defaultOpen ? ['panel'] : []} lazyload={false}>
      <Collapse.Item
        name="panel"
        showExpandIcon={false}
        header={
          <div className="collapsible-summary">
            <div className="table-panel-title">
              <strong>{title}</strong>
              {subtitle ? <span>{subtitle}</span> : null}
            </div>
            <div className="collapsible-trailing">
              {meta ? <div className="table-panel-tags">{meta}</div> : null}
              <ChevronIcon className="collapsible-chevron" size={15} aria-hidden="true" />
            </div>
          </div>
        }
      >
        <div className="collapsible-body">{children}</div>
      </Collapse.Item>
    </Collapse>
  );
}

type SettingsGroupProps = {
  settingId?: string;
  title: ReactNode;
  /** 一句话说明这一组管什么；不要写成段落，页面上没有地方放长文。 */
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
};

/**
 * 设置分组：一条标题行 + 若干「标签 / 控件」行，整组是一块面而不是一叠卡片。
 *
 * 分组之间靠留白和这一层描边区分，组内每一行只画一条分隔线。以前每个字段都是一张独立
 * 卡片，字段一多页面就变成一堆等高方块：既读不出哪些属于同一件事，也看不出谁是重点。
 */
export function SettingsGroup({ title, description, actions, children, settingId }: SettingsGroupProps) {
  return (
    <section className="settings-group">
      <header className="settings-group-head" data-setting={settingId} tabIndex={settingId ? -1 : undefined}>
        <div className="settings-group-copy">
          <h2>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="settings-group-actions">{actions}</div> : null}
      </header>
      <div className="settings-group-body">{children}</div>
    </section>
  );
}

type SettingRowProps = {
  settingId?: string;
  label: ReactNode;
  /** 必填字段：标签前画 Arco Form 的红色星号，语义由校验错误文案承担，星号只是视觉标记。 */
  required?: boolean;
  /** 纯文字用说明按钮；链接、操作提示等节点保留在控件下方。 */
  hint?: ReactNode;
  /** 给控件一个 id，标签才能点进输入框。 */
  htmlFor?: string;
  error?: string;
  /** 控件本身很宽（JSON、多行文本）时改成上下排。 */
  wide?: boolean;
  children: ReactNode;
};

/** 与标签并列，不把按钮放进 label，避免点说明时也切换开关。 */
function FieldHelp({ name, text }: { name: string; text: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const InfoIcon = appIcons.info;
  return (
    <>
      <ArcoPopover
        position="top"
        trigger={['hover', 'focus', 'click']}
        popupVisible={open}
        onVisibleChange={setOpen}
        triggerProps={{ clickToClose: false, containerScrollToClose: true, boundaryDistance: { left: 12, top: 8 } }}
        style={{ maxWidth: 'min(320px, calc(100vw - 24px))' }}
        content={<span className="setting-help-text">{text}</span>}
      >
        <ArcoAction
          iconOnly
          className="setting-help"
          aria-label={SETTINGS_LABELS.fieldHelp(name)}
          aria-expanded={open}
          aria-describedby={id}
        >
          <InfoIcon size={14} aria-hidden="true" />
        </ArcoAction>
      </ArcoPopover>
      <span id={id} hidden>{text}</span>
    </>
  );
}

/** 默认左名右值。显式 wide 或容器过窄时上下排，报错始终紧跟控件。 */
export function SettingRow({
  label,
  required = false,
  hint,
  htmlFor,
  error,
  wide = false,
  children,
  settingId,
}: SettingRowProps) {
  const LabelTag = htmlFor ? 'label' : 'span';
  const help = typeof hint === 'string' ? hint.trim() : '';
  return (
    <div
      className={`setting-row${wide ? ' is-wide' : ''}`}
      data-setting={settingId ?? htmlFor}
      tabIndex={settingId || htmlFor ? -1 : undefined}
    >
      <div className="setting-row-label">
        <LabelTag className="setting-row-name" {...(htmlFor ? { htmlFor } : {})}>
          {required ? (
            <span className="setting-row-required" aria-hidden="true">
              *
            </span>
          ) : null}
          {label}
        </LabelTag>
        {help ? <FieldHelp name={typeof label === 'string' ? label : '字段'} text={help} /> : null}
      </div>
      <div className="setting-row-control">
        {children}
        {typeof hint !== 'string' && hint ? <span className="setting-row-hint">{hint}</span> : null}
        {error ? <span className="setting-row-error">{error}</span> : null}
      </div>
    </div>
  );
}
