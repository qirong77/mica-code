import { createElement, type ForwardRefRenderFunction, type HTMLAttributes, type KeyboardEvent, type ReactElement } from 'react';
import Dropdown from '@arco-design/web-react/es/Dropdown';
import { describe, expect, it, vi } from 'vitest';
import { MenuItem, MenuList, MenuSubmenu, type MenuListProps } from './ActionMenu.js';

// Keep the existing Node-only UI test environment; focus targets model the DOM boundary.
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (current: unknown) => ({ current }),
  useImperativeHandle: () => {},
  useEffect: () => {},
}));

function keyboardHandler(props: MenuListProps = {}) {
  const render = (MenuList as unknown as { render: ForwardRefRenderFunction<HTMLDivElement, MenuListProps> }).render;
  const element = render(props, null) as ReactElement<HTMLAttributes<HTMLDivElement>>;
  return element.props.onKeyDown!;
}

function menuFixture() {
  const ownerDocument = { activeElement: null as unknown };
  const rows: HTMLElement[] = [];
  const menu = {
    ownerDocument,
    querySelectorAll: () => rows,
    closest: (selector: string) => (selector === '.mica-menu' ? menu : null),
  } as unknown as HTMLDivElement;

  function item(options: { disabled?: boolean; ariaDisabled?: boolean; nested?: boolean } = {}) {
    const row = {
      closest: () => (options.nested ? {} : menu),
      matches: (selector: string) =>
        !!(
          (options.disabled && selector.includes(':disabled')) ||
          (options.ariaDisabled && selector.includes('[aria-disabled="true"]'))
        ),
      focus: vi.fn(() => {
        ownerDocument.activeElement = row;
      }),
    };
    rows.push(row as unknown as HTMLElement);
    return row;
  }

  function input(tag: 'input' | 'textarea' | 'contenteditable') {
    const target = {
      getAttribute: () => 'true',
      closest: (selector: string): unknown => {
        if (selector === '.mica-menu') return menu;
        if (selector === '[contenteditable]') return tag === 'contenteditable' ? target : null;
        return tag !== 'contenteditable' && selector.includes(tag) ? target : null;
      },
    };
    return target as unknown as HTMLElement;
  }

  function press(handler: ReturnType<typeof keyboardHandler>, key: string, target: HTMLElement = menu) {
    const event = {
      key,
      target,
      currentTarget: menu,
      defaultPrevented: false,
      preventDefault: vi.fn(() => {
        event.defaultPrevented = true;
      }),
      stopPropagation: vi.fn(),
    };
    handler(event as unknown as KeyboardEvent<HTMLDivElement>);
    return event;
  }

  return { menu, ownerDocument, item, input, press };
}

describe('MenuSubmenu', () => {
  it('delegates desktop hover, click, placement and collision handling to Arco', () => {
    const children = createElement(MenuItem, { children: '角色' });
    const droplist = createElement(MenuList, { children: '选项' });
    const onVisibleChange = vi.fn();
    const result = MenuSubmenu({ children, droplist, popupVisible: true, onVisibleChange });
    expect(result.type).toBe(Dropdown);
    expect(result.props).toMatchObject({
      droplist,
      trigger: ['hover', 'click'],
      triggerProps: { position: 'rt', popupHoverStay: true, autoFitPosition: true, autoFixPosition: true },
    });
    const popup = result as ReactElement<{ onVisibleChange(open: boolean): void }>;
    popup.props.onVisibleChange(false);
    expect(onVisibleChange).toHaveBeenCalledExactlyOnceWith(false);
    onVisibleChange.mockClear();
    const closed = MenuSubmenu({ children, droplist: null, popupVisible: false, onVisibleChange }) as typeof popup;
    expect(closed.type).toBe(Dropdown);
    closed.props.onVisibleChange(false);
    expect(onVisibleChange).not.toHaveBeenCalled();
  });

  it('does not add a second popup to mobile drill-down or disabled actions', () => {
    const children = createElement(MenuItem, { children: '角色' });
    const disabled = createElement(MenuItem, { disabled: true });
    const props = { children, popupVisible: false, onVisibleChange: vi.fn() };
    expect(MenuSubmenu(props)).toBe(children);
    expect(MenuSubmenu({ ...props, children: disabled, droplist: createElement(MenuList) })).toBe(disabled);
  });
});

describe('shared action-menu keyboard behavior', () => {
  it('wraps between enabled items in the current menu, including Home and End', () => {
    const { ownerDocument, item, press } = menuFixture();
    const first = item();
    const disabled = item({ disabled: true });
    const ariaDisabled = item({ ariaDisabled: true });
    const nested = item({ nested: true });
    const last = item();
    const handle = keyboardHandler();

    expect(press(handle, 'ArrowDown').defaultPrevented).toBe(true);
    expect(ownerDocument.activeElement).toBe(first);
    press(handle, 'ArrowDown');
    expect(ownerDocument.activeElement).toBe(last);
    press(handle, 'ArrowDown');
    expect(ownerDocument.activeElement).toBe(first);
    press(handle, 'ArrowUp');
    expect(ownerDocument.activeElement).toBe(last);
    press(handle, 'Home');
    expect(ownerDocument.activeElement).toBe(first);
    press(handle, 'End');
    expect(ownerDocument.activeElement).toBe(last);
    for (const skipped of [disabled, ariaDisabled, nested]) expect(skipped.focus).not.toHaveBeenCalled();
  });

  it('preserves editing keys and closes once on Escape or Tab without trapping Tab', () => {
    const { item, input, press } = menuFixture();
    const row = item();
    const onClose = vi.fn();
    const handle = keyboardHandler({ onClose });

    for (const tag of ['input', 'textarea', 'contenteditable'] as const) {
      for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
        const event = press(handle, key, input(tag));
        expect(event.defaultPrevented).toBe(false);
        expect(event.stopPropagation).not.toHaveBeenCalled();
      }
    }
    expect(row.focus).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    for (const key of ['Escape', 'Tab']) {
      onClose.mockClear();
      const event = press(handle, key, input('input'));
      expect(onClose).toHaveBeenCalledOnce();
      expect(event.stopPropagation).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(key === 'Escape');
    }
  });

  it('keeps keyboard focus visible by scrolling only the open menu', () => {
    const { menu, item, press } = menuFixture();
    Object.assign(menu, { scrollTop: 0, clientHeight: 90, scrollHeight: 300, getBoundingClientRect: () => ({ top: 8, bottom: 98 }) });
    Object.assign(item(), { getBoundingClientRect: () => ({ top: 8 - menu.scrollTop, bottom: 38 - menu.scrollTop }) });
    Object.assign(item(), { getBoundingClientRect: () => ({ top: 278 - menu.scrollTop, bottom: 308 - menu.scrollTop }) });
    const handle = keyboardHandler();
    press(handle, 'End');
    expect(menu.scrollTop).toBe(210);
    press(handle, 'Home');
    expect(menu.scrollTop).toBe(0);
  });
});
