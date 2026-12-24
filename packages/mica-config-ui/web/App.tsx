import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DialogHost } from './components/DialogHost.js';
import { ArcoSettings } from './components/ArcoSettings.js';
import { Sidebar, type ConfigWebAppSection } from './layout/Sidebar.js';
import { CapabilitiesPage } from './pages/CapabilitiesPage.js';
import { AppearancePage } from './pages/AppearancePage.js';
import { ConfigPage } from './pages/ConfigPage.js';
import { McpPage } from './pages/McpPage.js';
import { NetworkProxyPage } from './pages/NetworkProxyPage.js';
import { PluginsPage } from './pages/PluginsPage.js';
import { RolesPage } from './pages/RolesPage.js';
import { SessionsPage } from './pages/SessionsPage.js';
import { SkillsPage } from './pages/SkillsPage.js';
import { PerformancePage } from './pages/PerformancePage.js';
import { connectHeartbeat } from './api.js';
import { revealSetting, type SettingResult } from './settingsSearch.js';
import { hasConfigWebThemeHost } from './theme.js';
import type { ConfigWebCapabilitiesRuntime, ConfigWebPluginNewSession } from '../src/shared/types.js';

export type ConfigWebAppProps = {
  /**
   * 打开时落到的页面。桌面端把配置页当整页打开，由入口决定（设置 → config，插件菜单 →
   * plugins）。缺省读地址栏的 `section`，浏览器宿主因此仍能深链。
   */
  initialSection?: ConfigWebAppSection;
  /** 打开时直接落到某个插件的详情（桌面端的插件菜单用）。 */
  initialPluginId?: string | null;
  /** 当前工作区，作为插件动作上下文；独立配置页不传。 */
  actionCwd?: string;
  /** 当前会话的真实能力与提示词，由会话宿主提供。 */
  capabilitiesRuntime?: ConfigWebCapabilitiesRuntime;
  /** 回到应用：由宿主提供时导航栏顶部出现「返回应用」，浏览器宿主不传。 */
  onClose?(): void;
  closeLabel?: string;
  /**
   * 插件动作要求「开一个新会话去做」时由宿主接手（桌面端会开页签、把提示词放进输入框）。
   *
   * 浏览器宿主没有会话可开，不传；页面据此如实提示「在桌面端里点」，不假装已经跳过去。
   */
  onNewSession?(task: ConfigWebPluginNewSession): boolean | void;
  /**
   * 打开插件自己的整页（清单 `desktop.page`）：整页是宿主画的，配置页只是那个入口。
   * 浏览器宿主不传，插件详情里因此不出现那个按钮。
   */
  onOpenPluginPage?(pluginId: string): boolean | void | Promise<boolean | void>;
  /**
   * 宿主自己的统计页内容（桌面端是用量全景）。
   *
   * 传了才在导航里出现 Stats，并与其它页签一样渲染在右侧内容区；浏览器配置页不传。
   */
  statsPage?: ReactNode;
};

export function App({
  initialSection,
  initialPluginId = null,
  actionCwd,
  capabilitiesRuntime,
  onClose,
  closeLabel,
  onNewSession,
  onOpenPluginPage,
  statsPage,
}: ConfigWebAppProps = {}) {
  const [section, setSection] = useState<ConfigWebAppSection>(
    () => initialSection ?? readInitialSection(statsPage !== undefined),
  );
  // 当前打开的插件详情：宿主（插件菜单）或地址栏（浏览器深链）指定，插件页只负责呈现。
  const [pluginId, setPluginId] = useState<string | null>(() => initialPluginId ?? readInitialPluginId());
  const [jump, setJump] = useState<SettingResult | null>(null);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (jump && content.current) return revealSetting(content.current, jump);
  }, [jump]);

  /**
   * 各页都是自动保存，切页面不用问「要不要放弃修改」；页面卸载时自己的 hook 会把最后
   * 一批改动发出去。
   */
  function changeSection(nextSection: ConfigWebAppSection, result?: SettingResult) {
    setJump(result ? { ...result } : null);
    setSection(nextSection);
    // 切走再回来不该又落在某个插件的详情上：那里是上一处的选择。
    setPluginId(null);
    writeUrl({ section: nextSection, plugin: null });
  }

  /** 插件页里选中 / 退出详情。地址栏同步，浏览器宿主刷新后仍停在同一处。 */
  function selectPlugin(nextPluginId: string | null) {
    setJump(null);
    setPluginId(nextPluginId);
    writeUrl({ section, plugin: nextPluginId });
  }

  useEffect(() => {
    const socket = connectHeartbeat();
    return () => socket?.close();
  }, []);

  return (
    <div className="mica-config-ui" data-tab-default="allow">
      <ArcoSettings>
        <main className="app-shell">
          <Sidebar
            section={section}
            onChange={changeSection}
            onClose={onClose}
            closeLabel={closeLabel}
            statsAvailable={statsPage !== undefined}
          />
          <div className="content-shell" ref={content}>
            {section === 'config' ? <ConfigPage jump={jump} /> : null}
            {section === 'appearance' ? <AppearancePage /> : null}
            {section === 'network' ? <NetworkProxyPage /> : null}
            {section === 'stats' ? statsPage : null}
            {section === 'performance' ? <PerformancePage /> : null}
            {section === 'sessions' ? <SessionsPage /> : null}
            {section === 'roles' ? <RolesPage /> : null}
            {section === 'mcp' ? <McpPage jump={jump} /> : null}
            {section === 'skills' ? <SkillsPage /> : null}
            {section === 'capabilities' ? (
              <CapabilitiesPage key={capabilitiesRuntime?.key ?? 'defaults'} runtime={capabilitiesRuntime} jump={jump} />
            ) : null}
            {section === 'plugins' ? (
              <PluginsPage
                pluginId={pluginId}
                actionCwd={actionCwd}
                onSelectPlugin={selectPlugin}
                onNewSession={onNewSession}
                onOpenPluginPage={onOpenPluginPage}
              />
            ) : null}
          </div>
        </main>
        <DialogHost />
      </ArcoSettings>
    </div>
  );
}

function readInitialSection(statsAvailable: boolean): ConfigWebAppSection {
  const candidate = new URLSearchParams(window.location.search).get('section');
  return isSectionAvailable(candidate, statsAvailable) ? (candidate as ConfigWebAppSection) : 'config';
}

/** 深链里的插件详情（`?section=plugins&plugin=<id>`）：只认非空字符串，存在性由插件页判断。 */
function readInitialPluginId(): string | null {
  const candidate = new URLSearchParams(window.location.search).get('plugin');
  return candidate ? candidate : null;
}

/** 地址栏只留「在哪一页、哪个插件」两个参数，其余查询串原样保留。 */
function writeUrl({ section, plugin }: { section: ConfigWebAppSection; plugin: string | null }) {
  const url = new URL(window.location.href);
  url.searchParams.set('section', section);
  if (plugin) url.searchParams.set('plugin', plugin);
  else url.searchParams.delete('plugin');
  window.history.replaceState(null, '', url);
}

/** 深链里的 section 必须真的存在（且这个宿主真的有这一页），否则退回 Config。 */
function isSectionAvailable(candidate: string | null, statsAvailable: boolean): boolean {
  if (!candidate) return false;
  const known: ConfigWebAppSection[] = [
    'config',
    ...(hasConfigWebThemeHost() ? (['appearance'] as const) : []),
    'network',
    ...(statsAvailable ? (['stats'] as const) : []),
    'performance',
    'sessions',
    'roles',
    'mcp',
    'skills',
    'capabilities',
    'plugins',
  ];
  if (!known.includes(candidate as ConfigWebAppSection)) return false;
  return true;
}
