import { describe, expect, it } from 'vitest';
import { parsePluginManifest } from './PluginManifest.js';

function base(extra: Record<string, unknown> = {}) {
  return { id: 'demo', name: 'Demo', version: '1.0.0', ...extra };
}

describe('parsePluginManifest defaultDisabled', () => {
  it('默认启用；只有显式声明 true 才默认停用', () => {
    const plain = parsePluginManifest(base());
    expect(plain.ok).toBe(true);
    if (plain.ok) expect(plain.manifest.defaultDisabled).toBeUndefined();

    const flagged = parsePluginManifest(base({ defaultDisabled: true }));
    expect(flagged.ok).toBe(true);
    if (flagged.ok) expect(flagged.manifest.defaultDisabled).toBe(true);

    const truthy = parsePluginManifest(base({ defaultDisabled: 'yes' }));
    expect(truthy.ok).toBe(true);
    if (truthy.ok) expect(truthy.manifest.defaultDisabled).toBeUndefined();
  });
});

describe('shortcut ids', () => {
  const parse = (shortcuts: unknown[]) => parsePluginManifest(base({ desktop: { panel: { shortcuts } } }));

  it('preserves optional ids and accepts legacy shortcuts', () => {
    const result = parse([
      { id: 'check-1', label: '检查', action: 'check' },
      { label: '设置', section: '设置' },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.manifest.desktopPanel?.shortcuts).toEqual([
        { id: 'check-1', label: '检查', action: 'check' },
        { label: '设置', section: '设置' },
      ]);
    expect(parse([{ id: 'a'.repeat(64), label: '检查', action: 'check' }]).ok).toBe(true);
  });

  it('rejects invalid, overlong and duplicate ids', () => {
    for (const id of ['', ' ', 'UPPER', 'has space', '_start', 'a'.repeat(65), null, 1]) {
      expect(parse([{ id, label: '检查', action: 'check' }]).ok).toBe(false);
    }
    const duplicate = parse([
      { id: 'same', label: '一', action: 'a' },
      { id: 'same', label: '二', menu: 'b' },
    ]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error).toContain('重复');
  });
});

describe('parsePluginManifest desktop checks', () => {
  it('清单里的 completions 进 ` / ` 补全候选，坏条目让整份清单不通过', () => {
    const ok = parsePluginManifest(
      base({
        completions: [{ name: 'role', description: '记一条经验', insert: '用 demand_role 写回：' }],
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.manifest.completions).toHaveLength(1);

    const broken = parsePluginManifest(base({ completions: [{ name: 'role' }] }));
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.error).toContain('insert 不能为空');
  });

  it('reads the declared run requirements in declaration order', () => {
    const result = parsePluginManifest(base({ desktop: { checks: ['screen-recording', 'accessibility'] } }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopChecks).toEqual(['screen-recording', 'accessibility']);
  });

  it('defaults to no checks when the plugin declares nothing', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopChecks).toEqual([]);
  });

  it('rejects unknown check ids so a broken manifest shows up in the config page', () => {
    const unknownCheck = parsePluginManifest(base({ desktop: { checks: ['telepathy'] } }));
    expect(unknownCheck.ok).toBe(false);
    if (!unknownCheck.ok) expect(unknownCheck.error).toContain('未知检查项');

    const notArray = parsePluginManifest(base({ desktop: { checks: 'accessibility' } }));
    expect(notArray.ok).toBe(false);
    if (!notArray.ok) expect(notArray.error).toContain('必须是数组');
  });

  it('dedupes repeated check ids instead of rendering the row twice', () => {
    const result = parsePluginManifest(base({ desktop: { checks: ['accessibility', 'accessibility'] } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopChecks).toEqual(['accessibility']);
  });
});

describe('parsePluginManifest desktop composer', () => {
  it.each([undefined, {}, { entry: {} }, { page: true }, { composer: false }, { entry: {}, composer: false }])(
    'defaults composer to false unless explicitly enabled: %j',
    (desktop) => {
      const result = parsePluginManifest(base({ desktop }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.desktopComposer).toBe(false);
    },
  );

  it.each([{ composer: true }, { composer: true, entry: { label: 'Controls' } }, { composer: true, page: true }])(
    'accepts composer independently of desktop entries and pages: %j',
    (desktop) => {
      const result = parsePluginManifest(base({ desktop }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.desktopComposer).toBe(true);
    },
  );

  it('preserves other desktop capabilities alongside composer', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          composer: true,
          checks: ['accessibility'],
          entry: { label: 'Controls', placement: 'header' },
          page: true,
          panel: { label: 'Panel' },
          sessionMenu: [{ label: 'Copy', action: 'copy' }],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toMatchObject({
      desktopComposer: true,
      desktopChecks: ['accessibility'],
      desktopEntry: { label: 'Controls', placement: 'header' },
      desktopPage: { title: 'Controls' },
      desktopPanel: { label: 'Panel' },
      desktopSessionMenu: [{ label: 'Copy', action: 'copy' }],
    });
  });

  it.each([null, 'true', 'false', '', 0, 1, [], {}].map((composer) => ({ composer })))(
    'rejects nonboolean composer values: %j',
    ({ composer }) => {
      expect(parsePluginManifest(base({ desktop: { composer } }))).toEqual({
        ok: false,
        error: 'desktop.composer 必须是布尔值',
      });
    },
  );
});

describe('parsePluginManifest desktop client data', () => {
  it.each([undefined, {}, { entry: {} }, { composer: true }, { clientData: false }])(
    'defaults client data access to false: %j',
    (desktop) => {
      const result = parsePluginManifest(base({ desktop }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.desktopClientData).toBe(false);
    },
  );

  it.each([{ clientData: true }, { clientData: true, entry: {}, page: true, composer: true }])(
    'accepts explicit client data access independently of desktop UI: %j',
    (desktop) => {
      const result = parsePluginManifest(base({ desktop }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.desktopClientData).toBe(true);
    },
  );

  it.each([null, 'true', 'false', '', 0, 1, [], {}].map((clientData) => ({ clientData })))(
    'rejects nonboolean client data declarations: %j',
    ({ clientData }) => {
      expect(parsePluginManifest(base({ desktop: { clientData } }))).toEqual({
        ok: false,
        error: 'desktop.clientData 必须是布尔值',
      });
    },
  );
});

describe('parsePluginManifest desktop launcher', () => {
  const parse = (launcher: unknown) => parsePluginManifest(base({ desktop: { launcher } }));

  it.each([undefined, {}, { entry: {} }, { composer: true }])(
    'defaults launcher to null when omitted: %j',
    (desktop) => {
      const result = parsePluginManifest(base({ desktop }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.desktopLauncher).toBeNull();
    },
  );

  it('accepts a launcher without an entry and applies defaults', () => {
    const result = parse({ title: '  全局搜索  ' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopLauncher).toEqual({
      title: '全局搜索',
      shortcut: 'Alt+Space',
      width: 720,
      height: 480,
      background: false,
      focusOnShow: true,
    });
    expect(result.manifest.desktopEntry).toBeNull();
  });

  it('reads the optional focus-on-show flag', () => {
    const off = parse({ title: 'Browser', focusOnShow: false });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.manifest.desktopLauncher?.focusOnShow).toBe(false);
    const on = parse({ title: 'Browser', focusOnShow: true });
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.manifest.desktopLauncher?.focusOnShow).toBe(true);
    for (const focusOnShow of [null, 'true', 1, [], {}]) {
      expect(parse({ title: 'Browser', focusOnShow })).toEqual({
        ok: false,
        error: 'desktop.launcher.focusOnShow 必须是布尔值',
      });
    }
  });

  it('reads the optional eager background flag', () => {
    const result = parse({ title: 'Clipboard', background: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopLauncher?.background).toBe(true);
    const off = parse({ title: 'Clipboard', background: false });
    expect(off.ok && off.manifest.desktopLauncher?.background).toBe(false);
  });

  it.each([null, 'true', 1, [], {}].map((background) => ({ background })))(
    'rejects nonboolean background flags: %j',
    ({ background }) => {
      expect(parse({ title: 'Clipboard', background })).toEqual({
        ok: false,
        error: 'desktop.launcher.background 必须是布尔值',
      });
    },
  );

  it('accepts a shortcut setting that is declared in settings', () => {
    const result = parsePluginManifest(
      base({
        settings: [{ key: 'keyboardShortcut', type: 'text', label: '快捷键' }],
        desktop: {
          launcher: { title: 'Clipboard', shortcutSetting: ' keyboardShortcut ' },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopLauncher).toMatchObject({
        shortcutSetting: 'keyboardShortcut',
        background: false,
      });
    }
  });

  it('rejects a shortcut setting that is not declared', () => {
    expect(
      parsePluginManifest(
        base({
          settings: [{ key: 'roots', type: 'text', label: '目录' }],
          desktop: { launcher: { title: 'Clipboard', shortcutSetting: 'keyboardShortcut' } },
        }),
      ),
    ).toEqual({
      ok: false,
      error: 'desktop.launcher.shortcutSetting 必须是清单里已声明的设置键：keyboardShortcut',
    });
    expect(parse({ title: 'Clipboard', shortcutSetting: 'missing' })).toEqual({
      ok: false,
      error: 'desktop.launcher.shortcutSetting 必须是清单里已声明的设置键：missing',
    });
  });

  it.each([null, '', '  ', true, 1, [], {}].map((shortcutSetting) => ({ shortcutSetting })))(
    'rejects invalid shortcutSetting values: %j',
    ({ shortcutSetting }) => {
      expect(parse({ title: 'Clipboard', shortcutSetting })).toEqual({
        ok: false,
        error: 'desktop.launcher.shortcutSetting 必须是非空字符串',
      });
    },
  );

  it('validates the optional embedded web top inset', () => {
    const result = parse({ title: 'Browser', webContent: { top: 64 } });
    expect(result.ok && result.manifest.desktopLauncher?.webContent).toEqual({ top: 64 });
    for (const webContent of [null, {}, { top: -1 }, { top: 513 }, { top: 1.5 }, { top: '64' }]) {
      expect(parse({ title: 'Browser', webContent })).toEqual({
        ok: false,
        error: 'desktop.launcher.webContent.top 必须是 0–512 的整数',
      });
    }
  });

  it('preserves custom options alongside other desktop capabilities', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          launcher: { title: ' Search ', shortcut: ' CommandOrControl+K ', width: 900, height: 600 },
          entry: { label: 'Tools' },
          page: true,
          composer: true,
          checks: ['accessibility'],
          panel: true,
          sessionMenu: [{ label: 'Copy', action: 'copy' }],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).toMatchObject({
      desktopLauncher: { title: 'Search', shortcut: 'CommandOrControl+K', width: 900, height: 600 },
      desktopEntry: { label: 'Tools', placement: 'sidebar' },
      desktopPage: { title: 'Tools' },
      desktopComposer: true,
      desktopChecks: ['accessibility'],
      desktopPanel: { label: 'Demo' },
      desktopSessionMenu: [{ label: 'Copy', action: 'copy' }],
    });
  });

  it.each([
    { width: -1, height: 0, expectedWidth: 400, expectedHeight: 160 },
    { width: 400, height: 160, expectedWidth: 400, expectedHeight: 160 },
    { width: 1000, height: 800, expectedWidth: 1000, expectedHeight: 800 },
    { width: 2000, height: 1600, expectedWidth: 1000, expectedHeight: 800 },
  ])('clamps dimensions to supported bounds: %j', ({ width, height, expectedWidth, expectedHeight }) => {
    const result = parse({ title: 'Search', width, height });
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.manifest.desktopLauncher).toMatchObject({
        width: expectedWidth,
        height: expectedHeight,
      });
  });

  it.each([null, true, false, 'Search', 0, []].map((launcher) => ({ launcher })))(
    'rejects nonobject launcher declarations: %j',
    ({ launcher }) => {
      expect(parse(launcher)).toEqual({ ok: false, error: 'desktop.launcher 必须是对象' });
    },
  );

  it.each([undefined, null, '', '  ', true, 1, [], {}].map((title) => ({ title })))(
    'requires a nonempty title: %j',
    ({ title }) => {
      expect(parse({ title })).toEqual({ ok: false, error: 'desktop.launcher.title 必须是非空字符串' });
    },
  );

  it.each([null, '', '  ', true, 1, [], {}].map((shortcut) => ({ shortcut })))(
    'rejects invalid shortcuts: %j',
    ({ shortcut }) => {
      expect(parse({ title: 'Search', shortcut })).toEqual({
        ok: false,
        error: 'desktop.launcher.shortcut 必须是非空字符串',
      });
    },
  );

  for (const field of ['width', 'height'] as const) {
    it.each([null, '720', true, [], {}, NaN, Infinity, -Infinity].map((value) => ({ value })))(
      `rejects invalid ${field}: %j`,
      ({ value }) => {
        expect(parse({ title: 'Search', [field]: value })).toEqual({
          ok: false,
          error: `desktop.launcher.${field} 必须是有限数字`,
        });
      },
    );
  }
});

describe('parsePluginManifest desktop entry', () => {
  it('reads the sidebar label a plugin asks for', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: '连接' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopEntry).toEqual({ label: '连接', placement: 'sidebar' });
  });

  it('moves the entry into the top bar when the manifest asks for placement: header', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Schedule', placement: 'header' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopEntry).toEqual({ label: 'Schedule', placement: 'header' });
    }
  });

  it('rejects an unknown placement instead of quietly drawing the entry elsewhere', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Schedule', placement: 'titlebar' } } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('placement');
  });

  it('puts a top-position sidebar entry before the fixed navigation', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Automation', position: 'top' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopEntry).toEqual({
        label: 'Automation',
        placement: 'sidebar',
        position: 'top',
      });
    }
  });

  it('rejects an unknown entry position', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Automation', position: 'middle' } } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('position');
  });

  it('falls back to the plugin name when the label is empty or missing', () => {
    const blank = parsePluginManifest(base({ desktop: { entry: { label: '  ' } } }));
    expect(blank.ok).toBe(true);
    if (blank.ok) expect(blank.manifest.desktopEntry).toEqual({ label: 'Demo', placement: 'sidebar' });

    const absent = parsePluginManifest(base({ desktop: { entry: {} } }));
    expect(absent.ok).toBe(true);
    if (absent.ok) expect(absent.manifest.desktopEntry).toEqual({ label: 'Demo', placement: 'sidebar' });
  });

  it('keeps entry and checks independent under the same desktop section', () => {
    const result = parsePluginManifest(base({ desktop: { checks: ['accessibility'], entry: { label: '连接' } } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopChecks).toEqual(['accessibility']);
    expect(result.manifest.desktopEntry).toEqual({ label: '连接', placement: 'sidebar' });
  });

  it('rejects a malformed entry instead of silently dropping the sidebar row', () => {
    const notObject = parsePluginManifest(base({ desktop: { entry: 'servers' } }));
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error).toContain('desktop.entry');

    const badLabel = parsePluginManifest(base({ desktop: { entry: { label: 42 } } }));
    expect(badLabel.ok).toBe(false);
    if (!badLabel.ok) expect(badLabel.error).toContain('label');
  });

  it('has no sidebar entry by default', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopEntry).toBeNull();
  });
});

describe('parsePluginManifest desktop background sessions', () => {
  it('reads the opt-in only together with desktop.background', () => {
    const result = parsePluginManifest(base({ desktop: { background: true, backgroundSessions: true } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopBackgroundSessions).toBe(true);
  });

  it('rejects the session flag without a background host', () => {
    const result = parsePluginManifest(base({ desktop: { backgroundSessions: true } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('desktop.background: true');
  });

  it('rejects a non-boolean flag', () => {
    const result = parsePluginManifest(base({ desktop: { background: true, backgroundSessions: 'yes' } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('backgroundSessions');
  });
});

describe('parsePluginManifest desktop page', () => {
  it('reserves the pages namespace when declaring a custom route', () => {
    const result = parsePluginManifest(base({ id: 'pages', desktop: { page: { route: 'console' } } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('宿主保留');
  });
  it('preserves a custom route independently of the entry and read-only module', () => {
    const result = parsePluginManifest(base({ web: true, desktop: { page: { title: 'Console', route: 'console' } } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopPage).toEqual({ title: 'Console', route: 'console' });
    expect(result.manifest.web).toBe(true);
    expect(result.manifest.desktopEntry).toBeNull();
  });

  it('rejects unsafe and reserved page routes rather than silently selecting the default', () => {
    for (const route of [
      null,
      true,
      1,
      '',
      'api',
      'pages',
      'API',
      '..',
      '../console',
      'a.b',
      'a/b',
      'a\\b',
      'a'.repeat(65),
    ]) {
      const result = parsePluginManifest(base({ desktop: { page: { route } } }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('desktop.page.route');
    }
  });

  it('only accepts an explicit boolean web declaration', () => {
    for (const web of [null, 'true', 1, [], {}]) {
      expect(parsePluginManifest(base({ web }))).toEqual({ ok: false, error: 'web 必须是布尔值' });
    }
    const result = parsePluginManifest(base({ web: false }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.web).toBe(false);
  });

  // api.ts 与 web.ts 是两条独立通道：同一个插件可以只声明其中一个，声明值也必须是显式布尔。
  it('only accepts an explicit boolean api declaration', () => {
    for (const api of [null, 'true', 1, [], {}]) {
      expect(parsePluginManifest(base({ api }))).toEqual({ ok: false, error: 'api 必须是布尔值' });
    }
    const disabled = parsePluginManifest(base({ api: false }));
    expect(disabled.ok).toBe(true);
    if (disabled.ok) expect(disabled.manifest.api).toBe(false);
    const enabled = parsePluginManifest(base({ api: true }));
    expect(enabled.ok).toBe(true);
    if (enabled.ok) expect(enabled.manifest.api).toBe(true);
  });

  it('turns the entry into a full page when desktop.page is declared', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Schedule' }, page: { title: '排期' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPage).toEqual({ title: '排期' });
  });

  it('accepts page: true and falls back to the entry label as the title', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: 'Schedule' }, page: true } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPage).toEqual({ title: 'Schedule' });
  });

  it('accepts a page without an entry and uses the plugin name as its title', () => {
    const result = parsePluginManifest(base({ desktop: { page: true } }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopEntry).toBeNull();
      expect(result.manifest.desktopPage).toEqual({ title: 'Demo' });
    }
  });

  it('leaves the page off by default', () => {
    const result = parsePluginManifest(base({ desktop: { entry: { label: '连接' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPage).toBeNull();
  });

  it('accepts a static page directory and keeps it on the page', () => {
    const result = parsePluginManifest(base({ desktop: { page: { title: '需求开发', static: 'page' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopPage).toEqual({ title: '需求开发', static: 'page' });
      expect(result.manifest.desktopEntry).toBeNull();
    }
  });

  it('rejects static page paths that leave the plugin directory', () => {
    for (const staticDir of ['../pages', 'page/next', '/abs', '.', '..', '', 1]) {
      const result = parsePluginManifest(base({ desktop: { page: { static: staticDir } } }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('desktop.page.static');
    }
  });
});

describe('parsePluginManifest desktop panel', () => {
  it('reads the panel label and the roles it is bound to', () => {
    const result = parsePluginManifest(
      base({ desktop: { panel: { label: '需求开发', roles: ['需求开发', ' 辅助 '] } } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopPanel).toEqual({
        label: '需求开发',
        roles: ['需求开发', '辅助'],
        display: 'drawer',
        status: false,
        plan: false,
        submenu: false,
        tag: false,
        planTrigger: true,
        menu: true,
        dynamicShortcuts: false,
        shortcuts: [],
      });
    }
  });

  it('falls back to the plugin name and treats a missing role list as "any role"', () => {
    const blank = parsePluginManifest(base({ desktop: { panel: { label: ' ' } } }));
    expect(blank.ok).toBe(true);
    if (blank.ok)
      expect(blank.manifest.desktopPanel).toEqual({
        label: 'Demo',
        roles: [],
        display: 'drawer',
        status: false,
        plan: false,
        submenu: false,
        tag: false,
        planTrigger: true,
        menu: true,
        dynamicShortcuts: false,
        shortcuts: [],
      });
  });

  it('reads the display form and rejects an unknown one', () => {
    const modal = parsePluginManifest(base({ desktop: { panel: { display: 'modal' } } }));
    expect(modal.ok).toBe(true);
    if (modal.ok) expect(modal.manifest.desktopPanel?.display).toBe('modal');

    const bad = parsePluginManifest(base({ desktop: { panel: { display: 'sheet' } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('display');
  });

  it('reads the entry action so a click runs it instead of opening the drawer', () => {
    const result = parsePluginManifest(base({ desktop: { panel: { label: '手机访问', open: 'show' } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPanel?.open).toBe('show');

    const noAction = parsePluginManifest(base({ desktop: { panel: { label: '手机访问' } } }));
    expect(noAction.ok).toBe(true);
    if (noAction.ok) expect(noAction.manifest.desktopPanel?.open).toBeUndefined();

    const bad = parsePluginManifest(base({ desktop: { panel: { open: 'Show It' } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('desktop.panel.open');
  });

  it('dedupes roles so the same role cannot render twice', () => {
    const result = parsePluginManifest(base({ desktop: { panel: { roles: ['需求开发', '需求开发'] } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPanel?.roles).toEqual(['需求开发']);
  });

  it('reads dynamicShortcuts so the page knows it has to ask the view for buttons', () => {
    const result = parsePluginManifest(base({ desktop: { panel: { dynamicShortcuts: true } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPanel?.dynamicShortcuts).toBe(true);

    const off = parsePluginManifest(base({ desktop: { panel: { label: 'x' } } }));
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.manifest.desktopPanel?.dynamicShortcuts).toBe(false);

    const bad = parsePluginManifest(base({ desktop: { panel: { dynamicShortcuts: 'yes' } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('dynamicShortcuts');
  });

  it('reads plan so the page keeps polling a Todo-style dock view', () => {
    const on = parsePluginManifest(base({ desktop: { panel: { label: 'Thread', plan: true } } }));
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.manifest.desktopPanel?.plan).toBe(true);

    const off = parsePluginManifest(base({ desktop: { panel: { label: 'Thread' } } }));
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.manifest.desktopPanel?.plan).toBe(false);

    const bad = parsePluginManifest(base({ desktop: { panel: { plan: 'yes' } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('desktop.panel.plan');
  });

  it('reads menu so a panel can stay out of the composer「＋」menu', () => {
    const off = parsePluginManifest(base({ desktop: { panel: { label: 'Subagent', menu: false } } }));
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.manifest.desktopPanel?.menu).toBe(false);

    // 没写这一位＝照旧进菜单：老清单不该因为多了这个字段就换位置。
    const on = parsePluginManifest(base({ desktop: { panel: { label: 'Subagent' } } }));
    expect(on.ok).toBe(true);
    if (on.ok) expect(on.manifest.desktopPanel?.menu).toBe(true);

    const shorthand = parsePluginManifest(base({ desktop: { panel: true } }));
    expect(shorthand.ok).toBe(true);
    if (shorthand.ok) expect(shorthand.manifest.desktopPanel?.menu).toBe(true);

    const bad = parsePluginManifest(base({ desktop: { panel: { menu: 'no' } } }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('desktop.panel.menu');
  });

  it('rejects a malformed panel instead of silently hiding the entry', () => {
    const notObject = parsePluginManifest(base({ desktop: { panel: 'demand-dev' } }));
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.error).toContain('desktop.panel');

    const badRoles = parsePluginManifest(base({ desktop: { panel: { roles: '需求开发' } } }));
    expect(badRoles.ok).toBe(false);
    if (!badRoles.ok) expect(badRoles.error).toContain('roles');
  });

  it('has no panel by default', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPanel).toBeNull();
  });

  it('keeps the quick-bar shortcuts in declaration order', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          panel: {
            roles: ['需求开发'],
            shortcuts: [
              { label: '立刻检查', action: 'check.now' },
              { label: '频道设置', section: '频道设置' },
            ],
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopPanel?.shortcuts).toEqual([
        { label: '立刻检查', action: 'check.now' },
        { label: '频道设置', section: '频道设置' },
      ]);
    }
  });

  it('reads a shortcut look so the host can draw it with its own theme', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          panel: {
            shortcuts: [{ label: '打开', action: 'open', style: { icon: 'globe', color: 'accent', iconOnly: true } }],
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopPanel?.shortcuts[0].style).toEqual({
        icon: 'globe',
        color: 'accent',
        iconOnly: true,
      });
    }
  });

  it('drops an unknown color or shape instead of drawing something else', () => {
    const result = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '打开', action: 'open', style: { color: 'purple' } }] } } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopPanel?.shortcuts[0].style).toBeUndefined();
  });

  it('rejects a shortcut that could not do anything when clicked', () => {
    const noTarget = parsePluginManifest(base({ desktop: { panel: { shortcuts: [{ label: '立刻检查' }] } } }));
    expect(noTarget.ok).toBe(false);
    if (!noTarget.ok) expect(noTarget.error).toContain('action、section、items、menu 或 openPage');

    const both = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '立刻检查', action: 'a', section: 'b' }] } } }),
    );
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.error).toContain('只能给');
  });

  it('accepts a shortcut that opens the plugin page itself', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          page: { title: '需求开发', static: 'page' },
          panel: { shortcuts: [{ label: '需求开发', openPage: true, style: { icon: 'clipboard-text' } }] },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.manifest.desktopPanel?.shortcuts).toEqual([
        { label: '需求开发', openPage: true, style: { icon: 'clipboard-text' } },
      ]);

    // 与别的形态并列就是清单错误：宿主不知道该开页面还是跑动作。
    const both = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '需求开发', openPage: true, action: 'open' }] } } }),
    );
    expect(both.ok).toBe(false);
    // 只认 `true`：写成别的类型是笔误，静默当成没写会让按钮点了没反应。
    const notBoolean = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '需求开发', openPage: 'yes' }] } } }),
    );
    expect(notBoolean.ok).toBe(false);
    if (!notBoolean.ok) expect(notBoolean.error).toContain('openPage 必须是布尔值');
  });

  it('accepts a grouped shortcut and a view-driven menu', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          panel: {
            shortcuts: [
              {
                label: '频道',
                items: [
                  { label: '同步频道', action: 'check.now' },
                  { label: '频道设置', section: '频道设置' },
                ],
              },
              { label: 'Pull Request', menu: 'reviews' },
            ],
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.desktopPanel?.shortcuts).toEqual([
        {
          label: '频道',
          items: [
            { label: '同步频道', action: 'check.now' },
            { label: '频道设置', section: '频道设置' },
          ],
        },
        { label: 'Pull Request', menu: 'reviews' },
      ]);
    }
  });

  it('rejects a menu entry that has both or neither target', () => {
    const empty = parsePluginManifest(base({ desktop: { panel: { shortcuts: [{ label: '频道', items: [] }] } } }));
    expect(empty.ok).toBe(false);

    const both = parsePluginManifest(
      base({
        desktop: {
          panel: {
            shortcuts: [{ label: '频道', items: [{ label: '同步', action: 'a', section: 'b' }] }],
          },
        },
      }),
    );
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.error).toContain('需要且只能给');

    const mixed = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '频道', menu: 'm', action: 'a' }] } } }),
    );
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.error).toContain('只能给');
  });

  it('lets a shortcut open a section on click and preview a menu on hover', () => {
    const result = parsePluginManifest(
      base({ desktop: { panel: { shortcuts: [{ label: '设置', section: '需求描述', menu: 'description' }] } } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.manifest.desktopPanel?.shortcuts).toEqual([
        { label: '设置', section: '需求描述', menu: 'description' },
      ]);

    // 只有 section + menu 这一种组合说得通；再带 action 或 items 就回到「猜意思」。
    const withAction = parsePluginManifest(
      base({
        desktop: { panel: { shortcuts: [{ label: '设置', section: 's', menu: 'm', action: 'a' }] } },
      }),
    );
    expect(withAction.ok).toBe(false);
  });
});

describe('parsePluginManifest requirements', () => {
  it('accepts the skills and desktop capability names', () => {
    const result = parsePluginManifest(base({ requires: ['skills', 'desktop', 'settings'] }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.requires).toEqual(['skills', 'desktop', 'settings']);
  });

  it('rejects capability names the host can never provide', () => {
    const result = parsePluginManifest(base({ requires: ['teleport'] }));
    expect(result.ok).toBe(false);
  });
});

describe('parsePluginManifest icon', () => {
  it('keeps the declared icon name', () => {
    const result = parsePluginManifest(base({ icon: 'list-checks' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.icon).toBe('list-checks');
  });

  it('leaves the icon empty so the interface can fall back to its default', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.icon).toBe('');
  });

  it('rejects names the interface could never resolve', () => {
    for (const icon of ['ListChecks', 'list_checks', 'list--checks', 'list checks', '图标']) {
      expect(parsePluginManifest(base({ icon })).ok).toBe(false);
    }
  });
});

describe('parsePluginManifest llm', () => {
  it('expands the llm declaration into ordinary settings fields', () => {
    const result = parsePluginManifest(base({ llm: { label: '起标题模型' } }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.llm).toMatchObject({ label: '起标题模型' });
    // 字段进同一个 settings 列表：存储、校验、按会话覆盖因此只有一条路径。
    expect(result.manifest.settings.map((field) => field.key)).toEqual([
      'useDefaultModel',
      'provider',
      'model',
    ]);
  });

  it('refuses a second declaration of the same keys', () => {
    const result = parsePluginManifest(
      base({
        llm: {},
        settings: [{ key: 'provider', label: '服务商', type: 'text' }],
      }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('provider');
  });

  it('rejects wrong types instead of rendering an unusable form', () => {
    const wrongString = parsePluginManifest(base({ llm: { label: 42 } }));
    expect(wrongString.ok).toBe(false);

    const wrongDescription = parsePluginManifest(base({ llm: { description: 42 } }));
    expect(wrongDescription.ok).toBe(false);
  });

  it('rejects the removed self-hosted endpoint fields instead of ignoring them', () => {
    const legacy = parsePluginManifest(
      base({ llm: { label: '起标题模型', baseUrlPlaceholder: 'https://api.openai.com/v1' } }),
    );
    expect(legacy.ok).toBe(false);
    if (!legacy.ok) expect(legacy.error).toContain('baseUrlPlaceholder');
  });

  it('is null when the plugin does not call a model', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.llm).toBeNull();
  });
});

describe('parsePluginManifest status rows', () => {
  it('defaults a row to text and keeps link as written', () => {
    const result = parsePluginManifest(
      base({
        status: [
          { key: 'phoneUrl', label: '手机链接', type: 'link' },
          { key: 'bridge', label: '本机桥' },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.status).toEqual([
      { key: 'phoneUrl', label: '手机链接', type: 'link' },
      { key: 'bridge', label: '本机桥', type: 'text' },
    ]);
  });

  it('is empty when the plugin declares nothing', () => {
    const result = parsePluginManifest(base());
    if (result.ok) expect(result.manifest.status).toEqual([]);
  });

  // 声明写错会让页面画出一行取不到值的状态，宁可加载阶段就报出来
  it('rejects rows without a key or with an unknown type', () => {
    expect(parsePluginManifest(base({ status: [{ label: '缺 key' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ status: [{ key: 'a', label: 'A', type: 'chart' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ status: [{ key: 'a' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ status: 'phoneUrl' })).ok).toBe(false);
  });

  it('rejects duplicate keys', () => {
    const result = parsePluginManifest(
      base({
        status: [
          { key: 'a', label: 'A' },
          { key: 'a', label: 'B' },
        ],
      }),
    );
    expect(result.ok).toBe(false);
  });
});

describe('parsePluginManifest settings-page actions', () => {
  it('keeps declared buttons in order with a neutral default tone', () => {
    const result = parsePluginManifest(
      base({
        actions: [
          {
            key: 'register',
            label: '登记到外部服务',
            description: '拿回访问链接',
            tone: 'primary',
            onSave: true,
          },
          { key: 'test-connection', label: '测试连接' },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.actions).toEqual([
      {
        key: 'register',
        label: '登记到外部服务',
        description: '拿回访问链接',
        tone: 'primary',
        onSave: true,
      },
      { key: 'test-connection', label: '测试连接', description: '', tone: 'neutral' },
    ]);
  });

  it('is empty when the plugin declares nothing', () => {
    const result = parsePluginManifest(base());
    if (result.ok) expect(result.manifest.actions).toEqual([]);
  });

  // 页面按 key 找处理器：重复的 key 会让其中一个按钮永远没反应，加载阶段就报出来
  it('rejects broken declarations', () => {
    expect(parsePluginManifest(base({ actions: 'register' })).ok).toBe(false);
    expect(parsePluginManifest(base({ actions: [{ label: '缺 key' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ actions: [{ key: 'Register It', label: 'x' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ actions: [{ key: 'a' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ actions: [{ key: 'a', label: 'A', tone: 'loud' }] })).ok).toBe(false);
    expect(parsePluginManifest(base({ actions: [{ key: 'a', label: 'A', onSave: 'yes' }] })).ok).toBe(false);
    expect(
      parsePluginManifest(
        base({
          actions: [
            { key: 'a', label: 'A' },
            { key: 'a', label: 'B' },
          ],
        }),
      ).ok,
    ).toBe(false);
  });
});

describe('parsePluginManifest desktop session menu', () => {
  it('reads the declared items in order', () => {
    const result = parsePluginManifest(
      base({
        desktop: { sessionMenu: [{ label: '复制会话', action: 'copy' }] },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopSessionMenu).toEqual([{ label: '复制会话', action: 'copy' }]);
  });

  it('is empty when the plugin declares nothing', () => {
    const result = parsePluginManifest(base());
    if (result.ok) expect(result.manifest.desktopSessionMenu).toEqual([]);
  });

  // 只给文案的菜单项点了没反应，只给 id 的在菜单上看不出来
  it('rejects items without a label or action', () => {
    expect(parsePluginManifest(base({ desktop: { sessionMenu: [{ label: '复制' }] } })).ok).toBe(false);
    expect(parsePluginManifest(base({ desktop: { sessionMenu: [{ action: 'copy' }] } })).ok).toBe(false);
    expect(parsePluginManifest(base({ desktop: { sessionMenu: { label: '复制' } } })).ok).toBe(false);
  });

  // 两个菜单项跑到同一个分支等于其中一个做了另一件事
  it('rejects duplicate action ids', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          sessionMenu: [
            { label: '复制', action: 'copy' },
            { label: '再复制', action: 'copy' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('keeps panel and session menu independent under the same desktop section', () => {
    const result = parsePluginManifest(
      base({ desktop: { panel: { label: '面板' }, sessionMenu: [{ label: '复制', action: 'copy' }] } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopPanel?.label).toBe('面板');
    expect(result.manifest.desktopSessionMenu).toHaveLength(1);
  });

  // 摆位是声明数据，宿主不认识具体插件：谁想放最上面就写 position
  it('keeps the declared position and leaves the default out of the item', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          sessionMenu: [
            { label: '快速压缩', action: 'quick', position: 'top' },
            { label: '复制', action: 'copy', position: 'bottom' },
            { label: '导出', action: 'export' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopSessionMenu).toEqual([
      { label: '快速压缩', action: 'quick', position: 'top' },
      { label: '复制', action: 'copy', position: 'bottom' },
      { label: '导出', action: 'export' },
    ]);
  });

  // 写错的值静默落到默认位置，等于作者以为生效了其实没有
  it('rejects an unknown position', () => {
    expect(
      parsePluginManifest(base({ desktop: { sessionMenu: [{ label: '压缩', action: 'quick', position: 'first' }] } }))
        .ok,
    ).toBe(false);
    expect(
      parsePluginManifest(base({ desktop: { sessionMenu: [{ label: '压缩', action: 'quick', position: 1 }] } })).ok,
    ).toBe(false);
  });

  // 一个插件的好几项共用一个图标就分不出哪一行是哪件事，所以图标可以按行声明
  it('keeps a per-item icon and leaves it out when the item declares none', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          sessionMenu: [
            { label: '快速压缩', action: 'quick', icon: 'eraser' },
            { label: '模型压缩', action: 'model', icon: 'sparkles' },
            { label: '复制', action: 'copy' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopSessionMenu).toEqual([
      { label: '快速压缩', action: 'quick', icon: 'eraser' },
      { label: '模型压缩', action: 'model', icon: 'sparkles' },
      { label: '复制', action: 'copy' },
    ]);
  });

  // 与清单顶层的 icon 同一套字符集：名字要能被界面当键查，写中文或路径没有意义
  it('rejects an icon name outside kebab-case', () => {
    for (const icon of ['Eraser', '快速', 'a/b', 42]) {
      expect(
        parsePluginManifest(base({ desktop: { sessionMenu: [{ label: '压缩', action: 'quick', icon }] } })).ok,
      ).toBe(false);
    }
  });

  // 与顶层 icon 一致：空字符串等于没写，回落到插件图标
  it('treats an empty icon as not declared', () => {
    const result = parsePluginManifest(
      base({ desktop: { sessionMenu: [{ label: '压缩', action: 'quick', icon: '' }] } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.desktopSessionMenu).toEqual([{ label: '压缩', action: 'quick' }]);
  });

  // 两处右键共用一份清单，只能在一处出现的项要能自己说出来
  it('keeps the declared surface and leaves the default out of the item', () => {
    const result = parsePluginManifest(
      base({
        desktop: {
          sessionMenu: [
            { label: '快速压缩', action: 'quick', surface: 'chat' },
            { label: '复制', action: 'copy' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.desktopSessionMenu).toEqual([
      { label: '快速压缩', action: 'quick', surface: 'chat' },
      { label: '复制', action: 'copy' },
    ]);
  });

  it('rejects an unknown surface', () => {
    for (const surface of ['both', 'Chat', 1]) {
      expect(
        parsePluginManifest(base({ desktop: { sessionMenu: [{ label: '压缩', action: 'quick', surface }] } })).ok,
      ).toBe(false);
    }
  });
});

describe('parsePluginManifest MCP', () => {
  it('only opts into a standalone MCP module when explicitly enabled', () => {
    for (const [input, enabled] of [
      [{}, false],
      [{ mcp: false }, false],
      [{ mcp: true }, true],
    ] as const) {
      const result = parsePluginManifest(base(input));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.mcp).toBe(enabled);
    }
  });

  it.each([null, 'mcp.ts', 1, {}, []].map((mcp) => ({ mcp })))('rejects a nonboolean declaration: %j', ({ mcp }) => {
    expect(parsePluginManifest(base({ mcp }))).toEqual({ ok: false, error: 'mcp 必须是布尔值' });
  });

  it('accepts role-gated MCP modules', () => {
    const result = parsePluginManifest(base({ mcp: true, mcpRoles: ['笔记', ' 笔记 '] }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.mcpRoles).toEqual(['笔记']);
  });

  it.each([null, '笔记', [1], ['']])('rejects invalid MCP role gates: %j', (mcpRoles) => {
    expect(parsePluginManifest(base({ mcpRoles })).ok).toBe(false);
  });
});

describe('parsePluginManifest skills', () => {
  it('reads relative skill directories in declaration order and drops repeats', () => {
    const result = parsePluginManifest(base({ skills: ['skills', 'skills', 'skills/solo'] }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.skills).toEqual(['skills', 'skills/solo']);
  });

  it('defaults to none so a plugin without skills reads the same as before', () => {
    const result = parsePluginManifest(base());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.skills).toEqual([]);
  });

  it('rejects paths that leave the plugin directory', () => {
    // 绝对路径能让一份插件指向机器上任意目录，`..` 能爬出插件目录——两者都让
    // 「这个插件带了什么」变得不可读，而这正是 plugin.json 存在的意义。
    const absolute = parsePluginManifest(base({ skills: ['/Users/me/skills'] }));
    expect(absolute.ok).toBe(false);
    if (!absolute.ok) expect(absolute.error).toContain('插件目录内的相对路径');

    const escaping = parsePluginManifest(base({ skills: ['../elsewhere'] }));
    expect(escaping.ok).toBe(false);
    if (!escaping.ok) expect(escaping.error).toContain('插件目录之外');

    const notArray = parsePluginManifest(base({ skills: 'skills' }));
    expect(notArray.ok).toBe(false);
    if (!notArray.ok) expect(notArray.error).toContain('必须是数组');
  });
});
