import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type ButtonHTMLAttributes,
  type ComponentProps,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
// 深路径导入：与控制台各页一致（ArcoSettings.tsx 也是这么写的）。barrel 会把整个
// Arco 都拉进调用方的 chunk，而这个菜单也要给「38px 的浏览器顶栏」这种小页面用。
import ArcoButton from '@arco-design/web-react/es/Button';
import Dropdown from '@arco-design/web-react/es/Dropdown';
// The host's ArcoProvider (or the editor's virtual theme) supplies the shared CSS.
import { clickCameFromTextSelection } from '../textSelection.js';

export type MenuListProps = HTMLAttributes<HTMLDivElement> & {
  autoFocus?: boolean;
  onClose?: () => void;
};

export type MenuItemProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: ReactNode;
  danger?: boolean;
  selected?: boolean;
};

/** 侧开动作菜单沿用 Arco SubMenu 的 Dropdown/Trigger 定位。条目仍复用 MenuList
 * 的禁用、文本选择和键盘规则。手机下钻不传 droplist，不挂载第二个弹层。 */
export function MenuSubmenu({
  children,
  droplist,
  popupVisible,
  onVisibleChange,
}: {
  children: ReactElement<MenuItemProps>;
  droplist?: ReactElement<MenuListProps> | null;
  popupVisible: boolean;
  onVisibleChange(visible: boolean): void;
}) {
  // Trigger 延时关窗时用的是移出瞬间的回调。移到相邻入口后，旧入口已经被受控值关闭，
  // 不能再用它迟到的 false 去收起新菜单。
  const current = useRef(popupVisible);
  useEffect(() => {
    current.current = popupVisible;
  }, [popupVisible]);
  // undefined 表示不启用级联；null 是已启用、等待触发后才读取数据的菜单。
  if (droplist === undefined || children.props.disabled) return children;
  return (
    <Dropdown
      droplist={popupVisible ? droplist : null}
      popupVisible={popupVisible}
      onVisibleChange={(open) => {
        if (open !== current.current) onVisibleChange(open);
      }}
      trigger={['hover', 'click']}
      triggerProps={{
        position: 'rt',
        // 首行对齐触发行：4px 菜单内边距 + 1px 描边；边缘自动翻到另一侧。
        popupAlign: { right: [5, -5], left: [5, -5] },
        autoFitPosition: true,
        autoFixPosition: true,
        popupHoverStay: true,
        clickToClose: false,
        containerScrollToClose: true,
        mouseEnterDelay: 120,
        mouseLeaveDelay: 180,
        duration: 0,
      }}
    >
      {children}
    </Dropdown>
  );
}

function enabledItems(menu: HTMLDivElement): HTMLElement[] {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'),
  ).filter((item) => item.closest('.mica-menu') === menu && !item.matches(':disabled, [aria-disabled="true"]'));
}

/** Menu surface and keyboard behavior; the host owns visibility and positioning. */
export const MenuList = forwardRef<HTMLDivElement, MenuListProps>(function MenuList(
  { autoFocus = false, onClose, className = '', role = 'menu', tabIndex = -1, onKeyDown, ...props },
  ref,
) {
  const menuRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => menuRef.current!, []);

  useEffect(() => {
    const menu = menuRef.current;
    if (autoFocus && menu) {
      const first =
        enabledItems(menu)[0] ?? menu.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)');
      (first ?? menu).focus({ preventScroll: true });
    }
  }, [autoFocus]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;

    const menu = event.currentTarget;
    const target = event.target as HTMLElement;
    if (target.closest('.mica-menu') !== menu) return;

    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation();
      if (event.key === 'Escape') event.preventDefault();
      onClose?.();
      return;
    }

    const editable = target.closest('[contenteditable]');
    if (
      target.closest('input, textarea') ||
      target.isContentEditable ||
      (editable && editable.getAttribute('contenteditable') !== 'false')
    ) {
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;

    const items = enabledItems(menu);
    if (!items.length) return;
    const current = items.indexOf(menu.ownerDocument.activeElement as HTMLElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % items.length
            : (current < 0 ? items.length : current) - 1;

    event.preventDefault();
    event.stopPropagation();
    const row = items[(next + items.length) % items.length];
    row.focus({ preventScroll: true });
    if (menu.scrollHeight > menu.clientHeight) {
      const bounds = menu.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < bounds.top) menu.scrollTop -= bounds.top - item.top;
      else if (item.bottom > bounds.bottom) menu.scrollTop += item.bottom - bounds.bottom;
    }
  }

  return (
    <div
      {...props}
      ref={menuRef}
      role={role}
      tabIndex={tabIndex}
      className={`mica-menu ${className}`.trim()}
      onKeyDown={handleKeyDown}
    />
  );
});

export const MenuItem = forwardRef<HTMLButtonElement, MenuItemProps>(function MenuItem(
  { icon, danger = false, selected, className = '', children, onClick, ...props },
  ref,
) {
  return (
    <ArcoButton
      {...props}
      ref={ref}
      htmlType="button"
      type="text"
      size="small"
      status={danger ? 'danger' : undefined}
      role={typeof selected === 'boolean' ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={typeof selected === 'boolean' ? selected : undefined}
      className={`mica-menu-item mica-arco-row${danger ? ' is-danger' : ''} ${className}`.trim()}
      // Arco forwards React's mouse event, despite declaring a DOM Event callback.
      // 「拖选行内文字后松手」的那次 click 不执行菜单动作，选区留给复制。
      onClick={((event: Parameters<NonNullable<MenuItemProps['onClick']>>[0]) => {
        if (clickCameFromTextSelection(event)) return;
        onClick?.(event);
      }) as unknown as ComponentProps<typeof ArcoButton>['onClick']}
    >
      {icon != null && icon !== false && (
        <span className="mica-menu-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      {children}
    </ArcoButton>
  );
});

export function MenuSeparator({ className = '', ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} role="separator" className={`mica-menu-separator ${className}`.trim()} />;
}
