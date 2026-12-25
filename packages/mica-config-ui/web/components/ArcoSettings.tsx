import { forwardRef, useEffect, type ButtonHTMLAttributes, type ComponentProps, type ReactNode } from 'react';
import ConfigProvider from '@arco-design/web-react/es/ConfigProvider';
import ArcoButton from '@arco-design/web-react/es/Button';
import Popover from '@arco-design/web-react/es/Popover';
import zhCN from '@arco-design/web-react/es/locale/zh-CN';
import '../arco-settings.css';

export { default as Button } from '@arco-design/web-react/es/Button';
export { default as Cascader } from '@arco-design/web-react/es/Cascader';
export { default as Input } from '@arco-design/web-react/es/Input';
export { default as InputNumber } from '@arco-design/web-react/es/InputNumber';
export { default as Radio } from '@arco-design/web-react/es/Radio';
export { default as Select } from '@arco-design/web-react/es/Select';
export { default as Tag } from '@arco-design/web-react/es/Tag';
export { default as ArcoTooltip } from '@arco-design/web-react/es/Tooltip';

// 按需样式没有加载 Arco 的全局缩放动画。Trigger 在整个入场期间都禁止鼠标事件，
// 不关掉这段计时，弹层出现后还要等 300ms 才能点击或从按钮移入。
export const ArcoPopover = forwardRef<unknown, ComponentProps<typeof Popover>>(function ArcoPopover(
  { triggerProps, ...props },
  ref,
) {
  // 悬停不移动焦点，Esc 可能落在输入框而不是 Arco 监听的锚点上。
  const { popupVisible, onVisibleChange, trigger = 'hover' } = props;
  const hover = trigger.includes('hover');
  const escToClose = triggerProps?.escToClose ?? props.escToClose ?? true;
  useEffect(() => {
    if (!hover || !popupVisible || !escToClose || !onVisibleChange) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onVisibleChange(false);
    };
    document.addEventListener('keydown', onEscape, true);
    return () => document.removeEventListener('keydown', onEscape, true);
  }, [escToClose, hover, popupVisible, onVisibleChange]);
  return (
    <Popover
      {...props}
      ref={ref}
      triggerProps={{
        duration: 0,
        mouseEnterDelay: 80,
        mouseLeaveDelay: 160,
        popupHoverStay: true,
        autoFitPosition: true,
        autoFixPosition: true,
        escToClose,
        ...triggerProps,
      }}
    />
  );
});

type ArcoActionProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  [key: `data-${string}`]: string | number | boolean | undefined;
  appearance?: 'text' | 'secondary' | 'primary' | 'outline';
  tone?: 'accent' | 'danger' | 'success' | 'warning';
  iconOnly?: boolean;
};

export const ArcoAction = forwardRef<HTMLButtonElement, ArcoActionProps>(function ArcoAction(
  { type = 'button', className = '', appearance = 'text', tone, children, onClick, ...props },
  ref,
) {
  return (
    <ArcoButton
      {...props}
      ref={ref}
      htmlType={type}
      type={appearance === 'text' && props['aria-pressed'] === true ? 'secondary' : appearance}
      status={tone === 'accent' ? undefined : tone}
      // Arco types this as DOM Event but forwards React's mouse event unchanged.
      onClick={onClick as ComponentProps<typeof ArcoButton>['onClick']}
      size="small"
      className={`mica-arco-action${tone === 'accent' ? ' mica-arco-action-accent' : ''} ${className}`.trim()}
    >
      {children}
    </ArcoButton>
  );
});

export function arcoPopupContainer(node?: HTMLElement): Element {
  if (!node) return document.body;
  return node.closest('.mica-config-ui') ?? document.body;
}

export function ArcoProvider({ children }: { children: ReactNode }) {
  return (
    <ConfigProvider size="small" locale={zhCN} autoInsertSpaceInButton={false} getPopupContainer={arcoPopupContainer}>
      {children}
    </ConfigProvider>
  );
}

export function ArcoSettings({ children }: { children: ReactNode }) {
  return (
    <div className="arco-settings">
      <ArcoProvider>{children}</ArcoProvider>
    </div>
  );
}
