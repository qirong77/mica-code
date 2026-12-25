import type { ConfigWebSection } from '../src/shared/types.js';
import { THEMES } from '@packages/mica-web-shared/theme.js';
import { SETTINGS_LABELS } from './labels.js';

export type SettingResult = {
  section: ConfigWebSection;
  label: string;
  keywords: string;
  anchor?: string;
  tab?: 'prompts' | 'tools' | 'skills' | 'mcpServers';
};

// 只索引固定的设置入口。搜索不加载其它页面，也不读取配置值或凭据。
const settings: SettingResult[] = [
  { section: 'config', label: 'New session default model', anchor: 'default-model-name', keywords: '新会话 默认模型 配置 model defaultModel' },
  {
    section: 'config',
    label: 'Providers and models',
    anchor: 'providers',
    keywords: '配置 添加服务商 provider models api key base 地址 密钥 鉴权 协议 测试连接',
  },
  { section: 'config', label: 'Default provider', anchor: 'default-model-provider', keywords: '默认服务商 配置 default provider' },
  { section: 'config', label: 'Reasoning effort', anchor: 'default-model-effort', keywords: '推理强度 配置 模型 effort reasoning' },
  {
    section: 'appearance',
    label: SETTINGS_LABELS.theme,
    anchor: 'theme',
    keywords: `主题 界面主题 外观 theme color 颜色 深色 暗色 亮色 跟随系统 auto ${THEMES.map(({ id, label }) => `${id} ${label}`).join(' ')}`,
  },
  {
    section: 'network',
    label: 'Network proxy mode',
    anchor: 'network-proxy-mode',
    keywords: '代理地址 直连 自动 系统代理 手动 http proxy url system manual',
  },
  { section: 'plugins', label: 'Plugin management', anchor: 'plugins', keywords: '插件管理 启用 停用 插件设置 搜索插件 extensions' },
  {
    section: 'mcp',
    label: 'MCP servers',
    anchor: 'mcp-servers',
    keywords: '添加服务 连接 地址 命令 环境变量 servers stdio http',
  },
  { section: 'roles', label: 'Roles and default system prompt', keywords: '角色 默认角色 role system prompt' },
  { section: 'skills', label: 'Skill management', keywords: '技能管理 新建技能 编辑 skill.md' },
  {
    section: 'capabilities',
    label: 'Prompts',
    tab: 'prompts',
    keywords: '能力 提示词注入 prompt controls',
  },
  { section: 'capabilities', label: 'Tool switches', tab: 'tools', keywords: '工具开关 能力 tools' },
  { section: 'capabilities', label: 'Skill switches', tab: 'skills', keywords: '技能开关 能力 skills' },
  { section: 'capabilities', label: 'MCP switches', tab: 'mcpServers', keywords: 'MCP 开关 能力 servers' },
  { section: 'sessions', label: 'Session history', keywords: '会话记录 历史 对话 上下文 history context' },
  { section: 'stats', label: 'Usage overview', keywords: '用量全景 统计 用量 usage tokens cost' },
  { section: 'performance', label: 'Performance diagnostics', keywords: '性能诊断 日志 耗时 渲染 内存 diagnostics logs' },
];

function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().trim();
}

export function searchSettings(query: string, sections: readonly ConfigWebSection[]) {
  const text = normalize(query);
  if (!text) return [];
  const terms = text.split(/\s+/);
  return settings
    .filter(({ section, label, keywords }) => {
      if (!sections.includes(section)) return false;
      const haystack = normalize(`${section} ${label} ${keywords}`);
      return terms.every((term) => haystack.includes(term));
    })
    .sort((a, b) => score(b) - score(a));

  function score({ section, label }: SettingResult) {
    if (text === section || text === normalize(label)) return 2;
    return normalize(label).includes(text) ? 1 : 0;
  }
}

/** 在本次页面中等待异步表单出现。用户开始下一次操作时不再抢焦点。 */
export function revealSetting(root: HTMLElement, { anchor, tab }: SettingResult) {
  const selector = tab ? `[data-tab-key="${tab}"]` : anchor ? `[data-setting="${anchor}"]` : '.page-head h1';
  let highlighted: HTMLElement | null = null;
  const observer = new MutationObserver(reveal);
  const pending = new AbortController();
  function stopWaiting() {
    observer.disconnect();
    pending.abort();
  }
  let timer = window.setTimeout(stopWaiting, 10000);
  function reveal() {
    const target = root.querySelector<HTMLElement>(selector) ?? root.querySelector<HTMLElement>('[data-setting-error]');
    if (!target) return false;
    stopWaiting();
    window.clearTimeout(timer);
    // 字段名旁的说明按钮也是可聚焦元素，但从搜索跳转时应该直接进入编辑区。
    const controls = target.querySelector<HTMLElement>(':scope > .setting-row-control') ?? target;
    const control = controls.querySelector<HTMLElement>(
      'input:checked, [role="radio"][aria-checked="true"], [tabindex="0"], button:enabled:not([tabindex="-1"]), input:enabled:not([type="radio"], [tabindex="-1"])',
    );
    (control ?? target).focus({ preventScroll: true });
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // 窄屏上的主题组可能比整页还高，让选中卡片留在视野内。
    const destination = control && target.offsetHeight > root.clientHeight ? control : target;
    destination.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
    highlighted = target;
    target.dataset.settingHighlight = 'true';
    timer = window.setTimeout(() => delete target.dataset.settingHighlight, 1800);
    return true;
  }
  if (!reveal()) {
    observer.observe(root, { childList: true, subtree: true });
    for (const type of ['keydown', 'pointerdown', 'focusin']) {
      document.addEventListener(type, stopWaiting, { capture: true, signal: pending.signal });
    }
  }
  return () => {
    stopWaiting();
    window.clearTimeout(timer);
    if (highlighted) delete highlighted.dataset.settingHighlight;
  };
}
