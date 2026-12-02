// Shared presentation helpers for the desktop renderer and runtime. Pure
// functions only: no React, no runtime deps, so the electron-vite renderer and
// the runtime bundle can both consume it.

export { formatElapsed, relativeTimeShort } from './time.js';
export {
  CONFIG_WEB_PORT_ENV,
  DEFAULT_CONFIG_WEB_PORT,
  DEFAULT_RUNTIME_PORT,
  DEFAULT_RUNTIME_URL,
  RUNTIME_LOOPBACK_HOST,
  RUNTIME_PORT_ENV,
  loopbackRuntimeUrl,
  parseRuntimePort,
} from './runtime-port.js';
export {
  isLoopbackRuntime,
  isSameRuntime,
  normalizeEntryAddress,
  normalizeRuntimeAddress,
  relayTokenOf,
  runtimeLabel,
} from './runtime-address.js';
export {
  APP_BASE_PATH,
  BROWSER_CHROME_PAGE_PATH,
  PLUGIN_PAGES_BASE_PATH,
  SHARE_BASE_PATH,
  TERMINAL_CONTROL_PREFIX,
  TERMINAL_PAGE_PATH,
  isAppPath,
  isBrowserChromePagePath,
  isPluginPageRoute,
  isPluginPagePath,
  isSharePath,
  isTerminalPagePath,
  isUnderBasePath,
  matchesPluginPagePath,
  normalizePathname,
  pluginPagePath,
  readPluginPageId,
  terminalControlPath,
  toAssetPath,
} from './app-paths.js';
export {
  CHROME_MESSAGE_PREFIX,
  chromeUpdateScript,
  encodeChromeMessage,
  parseChromeMessage,
} from './browser-chrome.js';
export type { ChromeMessage } from './browser-chrome.js';
export { compactUrl, filterRecent, isRecentUrl, moveHighlight } from './browser-recents.js';
export type { RecentEntry } from './browser-recents.js';
export { formatTokens } from './format.js';
export { DAY_MS, addDays, dayStartMs, localDayKey } from './stats-day.js';
export {
  countUsageRequests,
  MAIN_USAGE_SOURCE,
  USAGE_SOURCE_LABELS,
  usageSourceKey,
  usageSourceOf,
} from './usage-source.js';
export type { UsageSource, UsageSourceKind } from './usage-source.js';
export { parseUsageLedger } from './usage-ledger.js';
export type { UsageLedgerEntry } from './usage-ledger.js';
export { toolIcon, toolLabel } from './tools.js';
export {
  DEFAULT_SESSION_TIME_RANGE,
  SEARCH_TIERS,
  SESSION_TIME_RANGES,
  extractSnippet,
  foldSearchText,
  matchAllTokens,
  matchRanges,
  scoreSessionSearch,
  sessionTimeRange,
  sessionTimeSinceMs,
  tokenizeSearchQuery,
} from './session-search.js';
export type { SessionTimeRange } from './session-search.js';
export {
  applyUiStatePatch,
  isUiStateKey,
  sanitizeUiStateKeys,
  uiStateChangeSet,
  uiStateValuesEqual,
} from './ui-state.js';
export {
  DEFAULT_DARK_THEME,
  DEFAULT_LIGHT_THEME,
  DEFAULT_THEME_PREFERENCE,
  THEMES,
  THEME_PREFERENCES,
  THEME_UI_STATE_KEY,
  isThemeId,
  isThemePreference,
  normalizeThemePreference,
  resolveThemeName,
  themeAppearance,
  themeCanvasColor,
  themeLabel,
} from './theme.js';
export type { ResolvedTheme, ThemeAppearance, ThemeDefinition, ThemeId, ThemePreference } from './theme.js';
