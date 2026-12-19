import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { officialPluginManifests } from '../../mica-official-plugins/manifests.js';
import { DEFAULT_PLUGIN_ICON, PLUGIN_ICON_ASSETS, PLUGIN_ICONS, PluginIcon, resolvePluginIcon } from './pluginIcons.js';

/**
 * 图标表的两个约束：官方插件声明的名字必须真的解析得到（清单写错一个字母，界面上只会
 * 悄悄退成同一个默认图标），以及不认识的名称要有确定的兜底。名字空间有两半：lucide 线性
 * 图标（`PLUGIN_ICONS`）与整彩 SVG 资源（`PLUGIN_ICON_ASSETS`，`mascot-*`）。
 */
describe('plugin icons', () => {
  it('resolves the icon every official plugin declares', () => {
    for (const manifest of officialPluginManifests) {
      expect(manifest.icon, `${manifest.id} 没在 plugin.json 里声明 icon`).toBeTruthy();
      const registered =
        Object.prototype.hasOwnProperty.call(PLUGIN_ICONS, manifest.icon) ||
        Object.prototype.hasOwnProperty.call(PLUGIN_ICON_ASSETS, manifest.icon);
      expect(registered, `${manifest.id}: ${manifest.icon}`).toBe(true);
      expect(resolvePluginIcon(manifest.icon)).not.toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
    }
  });

  it('falls back to the default icon for names nobody registered', () => {
    expect(resolvePluginIcon('nope-not-a-plugin-icon')).toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
    expect(resolvePluginIcon('')).toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
    expect(resolvePluginIcon(undefined)).toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
  });

  it('resolves a registered name to its own component', () => {
    expect(resolvePluginIcon('list-checks')).toBe(PLUGIN_ICONS['list-checks']);
    expect(resolvePluginIcon('mascot-ask')).toBe(resolvePluginIcon('mascot-ask'));
    expect(resolvePluginIcon('mascot-ask')).not.toBe(resolvePluginIcon('mascot-todo'));
    expect(resolvePluginIcon('mascot-ask')).not.toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
  });

  it('uses the same monochrome glyph for both variants in compact toolbars', () => {
    for (const name of Object.keys(PLUGIN_ICON_ASSETS)) {
      const small = renderToStaticMarkup(createElement(resolvePluginIcon(name), { size: 16 }));
      expect(small, name).toContain('stroke="currentColor"');
      expect(small, name).not.toContain('<img');
      const plain = name.replace(/^mascot-tile-/, 'mascot-');
      expect(small, name).toBe(renderToStaticMarkup(createElement(resolvePluginIcon(plain), { size: 16 })));
      const card = renderToStaticMarkup(createElement(PluginIcon, { name, size: 18 }));
      expect(card, name).toContain('data-plugin-icon="asset"');
    }
  });

  it('keeps the full artwork in brand menus without changing toolbar icons or ordinary actions', () => {
    for (const name of ['mascot-role-switch', 'mascot-ssh', 'mascot-thread', 'mascot-tile-thread']) {
      const menu = renderToStaticMarkup(createElement(PluginIcon, { name, size: 16, variant: 'brand' }));
      const card = renderToStaticMarkup(createElement(PluginIcon, { name, size: 34 }));
      expect(menu, name).toContain('data-plugin-icon="asset"');
      expect(menu, name).toContain('width="16"');
      expect(menu.match(/src="[^"]+"/)?.[0], name).toBe(card.match(/src="[^"]+"/)?.[0]);
      expect(renderToStaticMarkup(createElement(PluginIcon, { name, size: 16 }))).toContain('stroke="currentColor"');
    }
    expect(resolvePluginIcon('cable', 'brand')).toBe(PLUGIN_ICONS.cable);
    expect(resolvePluginIcon('unknown', 'brand')).toBe(PLUGIN_ICONS[DEFAULT_PLUGIN_ICON]);
  });

  it('lightens only the transparent artwork in the plugin catalog', () => {
    const artwork = (name: string, variant: 'catalog' | 'brand') => {
      const html = renderToStaticMarkup(createElement(PluginIcon, { name, variant }));
      return decodeURIComponent(html.match(/src="data:image\/svg\+xml;charset=utf-8,([^"]+)"/)![1]!);
    };
    const original = PLUGIN_ICON_ASSETS['mascot-schedule']!;
    const catalog = artwork('mascot-schedule', 'catalog');
    expect(catalog).toContain('stroke-width="1.28"');
    expect(catalog).toContain('stroke-width="1.76"');
    expect(artwork('mascot-schedule', 'brand')).toBe(original);
    expect(artwork('mascot-tile-schedule', 'catalog')).toBe(PLUGIN_ICON_ASSETS['mascot-tile-schedule']);
    expect(resolvePluginIcon('clock', 'catalog')).toBe(PLUGIN_ICONS.clock);
  });

  it('matches header geometry and preserves explicit stroke, size and class in menus', () => {
    const header = renderToStaticMarkup(createElement(PluginIcon, { name: 'mascot-schedule', size: 14 }));
    expect(header).toContain('viewBox="0 0 24 24"');
    expect(header).toContain('width="14"');
    expect(header).toContain('stroke-width="2"');
    const menu = renderToStaticMarkup(
      createElement(PluginIcon, { name: 'mascot-role-switch', size: 15, strokeWidth: 1.75, className: 'menu-item' }),
    );
    expect(menu).toContain('width="15"');
    expect(menu).toContain('stroke-width="1.75"');
    expect(menu).toContain('menu-item');
  });

  it('keeps both mascot forms: plain sticker outline and tiled background', () => {
    const keys = Object.keys(PLUGIN_ICON_ASSETS);
    for (const key of keys) {
      const svg = PLUGIN_ICON_ASSETS[key]!;
      expect(svg.startsWith('<svg'), key).toBe(true);
      expect(svg, key).toContain('viewBox="0 0 128 128"');
      expect(svg, key).not.toMatch(/<script|onload=|href="http/i);
      if (key.startsWith('mascot-tile-')) {
        expect(svg, key).toContain('<rect width="128" height="128" rx="29"');
        expect(svg, key).toContain('linearGradient');
      } else {
        // 无底色：没有铺满画布的方形底板，靠矢量 stroke 描边在亮暗背景上都可读（不用滤镜，缩放不糊）。
        expect(svg, key).not.toContain('<rect width="128" height="128"');
        expect(svg, key).not.toContain('<filter');
        expect(svg, key).toContain('stroke="#132B5E"');
        expect(PLUGIN_ICON_ASSETS[`mascot-tile-${key.slice('mascot-'.length)}`], key).toBeTruthy();
      }
    }
  });
});
