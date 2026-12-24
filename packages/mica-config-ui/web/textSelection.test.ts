import { describe, expect, test } from 'vitest';
import {
  clickCameFromTextSelection,
  hasTextSelectionWithin,
  refocusPickerInputOnKeyDown,
} from './textSelection.js';

function fakeNode(collapsed: boolean, contains: boolean) {
  const node = {
    ownerDocument: {
      defaultView: {
        getSelection: () => ({
          isCollapsed: collapsed,
          containsNode: (target: unknown, partial: boolean) => target === node && partial && contains,
        }),
      },
    },
  };
  return node as unknown as Node;
}

describe('textSelection', () => {
  test('普通单击（选区已折叠）不拦截', () => {
    expect(clickCameFromTextSelection({ detail: 1, currentTarget: fakeNode(true, true) })).toBe(false);
  });

  test('拖选命中当前行时拦截（部分相交也算，跨行选区松手在行内同样拦）', () => {
    expect(clickCameFromTextSelection({ detail: 1, currentTarget: fakeNode(false, true) })).toBe(true);
  });

  test('选区在别处时不拦截本行动作', () => {
    expect(clickCameFromTextSelection({ detail: 1, currentTarget: fakeNode(false, false) })).toBe(false);
  });

  test('键盘触发（detail 0）不受选区影响', () => {
    expect(clickCameFromTextSelection({ detail: 0, currentTarget: fakeNode(false, true) })).toBe(false);
  });

  test('hasTextSelectionWithin 判空与无视图', () => {
    expect(hasTextSelectionWithin(null)).toBe(false);
    expect(hasTextSelectionWithin(undefined)).toBe(false);
    expect(hasTextSelectionWithin(fakeNode(false, true))).toBe(true);
    expect(hasTextSelectionWithin({} as Node)).toBe(false);
  });

  test('复制类修饰键、Enter/Tab/Escape 不接管', () => {
    const input = { focus: () => {}, dispatchEvent: () => true } as unknown as HTMLElement;
    const list = { ownerDocument: { activeElement: null, body: {}, execCommand: () => true } } as unknown as HTMLElement;
    // Node 测试环境没有 KeyboardEvent 全局；被测的守卫分支只读字段，用等价假事件即可。
    const ev = (init: { key: string; metaKey?: boolean }) => init as unknown as KeyboardEvent;
    expect(refocusPickerInputOnKeyDown(ev({ key: 'c', metaKey: true }), input, list)).toBe(false);
    expect(refocusPickerInputOnKeyDown(ev({ key: 'Enter' }), input, list)).toBe(false);
    expect(refocusPickerInputOnKeyDown(ev({ key: 'Tab' }), input, list)).toBe(false);
    expect(refocusPickerInputOnKeyDown(ev({ key: 'Escape' }), input, list)).toBe(false);
    expect(refocusPickerInputOnKeyDown(ev({ key: 'a' }), null, list)).toBe(false);
    expect(refocusPickerInputOnKeyDown(ev({ key: 'a' }), input, null)).toBe(false);
  });
});
