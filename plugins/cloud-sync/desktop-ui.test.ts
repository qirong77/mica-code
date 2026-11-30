import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

/**
 * 设备入口在输入框上方的工具条里，尺寸、底色、字号全部由宿主那份
 * `.chat-workspace-toolbar .arco-btn` 决定。少写 `arco-btn` 时浏览器会退回
 * 原生按钮样式——之前就渲染成了一个 72px 高的大方块，所以这里把类名锁住。
 */
it('设备入口复用工具条的 chip 类', () => {
  const source = readFileSync(new URL('./desktop.jsx', import.meta.url), 'utf8');
  const trigger = source.match(/className="([^"]*cloud-sync-device-trigger[^"]*)"/);
  expect(trigger?.[1].split(/\s+/)).toEqual(
    expect.arrayContaining(['arco-btn', 'chat-context-action', 'cloud-sync-device-trigger']),
  );
  expect(source.slice(source.indexOf('export function Composer'))).toMatch(
    /<div className="cloud-sync-device-composer" ref=\{rootRef\}>/,
  );
});
