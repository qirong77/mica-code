import React from 'react';
import { Box, Text, stringWidth, useTerminalSize } from '@anthropic/ink';
import { themeColors } from '../theme.js';
import { useScheduleState } from '../hooks/index.js';
import { messages, pendingInputs, responseText } from '../conversation/state.js';

// 选定图标（apps/desktop/resources/icon.svg 的晴蓝云朵）按 28 列采样得到的单色半块像素字符画：
// 云身、两只短耳、竖眼和底部边层都来自原图标；改图标时重新采样，不要手调字符。
export const WELCOME_ICON_LINES = [
  '     ▄██▄        ▄██▄',
  '     ████▄      ▄████',
  '      ▀██▀      ▀██▀',
  '         ▄██████▄▄',
  '      ▄▄███████████',
  '    ▄█████████████████▄▄',
  '   ██████  ███  ████████▄',
  '   ██████████████████████',
  '   ▀████████████████████',
  '     ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
] as const;

export const WELCOME_TITLE = '✦ Mica Code';
export const WELCOME_TAGLINE = 'Minimal, Intelligent, Cache-first Agent';
export const WELCOME_TIP = '/help for commands · /model to switch';

export const WELCOME_ICON_WIDTH = Math.max(...WELCOME_ICON_LINES.map((line) => stringWidth(line)));
export const WELCOME_ICON_HEIGHT = WELCOME_ICON_LINES.length;
export const WELCOME_TEXT_WIDTH = Math.max(
  stringWidth(WELCOME_TITLE),
  stringWidth(WELCOME_TAGLINE),
  stringWidth(WELCOME_TIP),
);

const WELCOME_PADDING_X = 2;
const WELCOME_COLUMN_GAP = 3;
const WELCOME_FULL_MIN_COLUMNS = WELCOME_PADDING_X * 2 + WELCOME_ICON_WIDTH + WELCOME_COLUMN_GAP + WELCOME_TEXT_WIDTH;
// 图标 10 行 + 上留白 1 行 + 提示框和状态栏至少 5 行：再矮就只剩文字，不把输入框挤出屏幕。
const WELCOME_FULL_MIN_ROWS = 18;
const FALLBACK_COLUMNS = 80;
const FALLBACK_ROWS = 24;

export interface WelcomeLayout {
  showIcon: boolean;
}

export function getWelcomeLayout(columns?: number, rows?: number): WelcomeLayout {
  const cols = Number.isFinite(columns) ? Math.floor(columns as number) : FALLBACK_COLUMNS;
  const terminalRows = Number.isFinite(rows) ? Math.floor(rows as number) : FALLBACK_ROWS;
  return { showIcon: cols >= WELCOME_FULL_MIN_COLUMNS && terminalRows >= WELCOME_FULL_MIN_ROWS };
}

export function hasWelcomeContent(
  messages: readonly unknown[],
  response: string,
  pending: readonly unknown[],
): boolean {
  return messages.length > 0 || response.length > 0 || pending.length > 0;
}

export function WelcomeView({ columns, rows }: { columns?: number; rows?: number } = {}): React.ReactNode {
  const layout = getWelcomeLayout(columns, rows);

  return (
    <Box flexDirection="column" paddingTop={1} paddingX={WELCOME_PADDING_X}>
      <Box flexDirection="row" alignItems="center" columnGap={WELCOME_COLUMN_GAP} minWidth={0}>
        {layout.showIcon ? (
          <Box flexShrink={0}>
            <Text>{WELCOME_ICON_LINES.join('\n')}</Text>
          </Box>
        ) : null}
        <Box flexDirection="column" flexShrink={1} minWidth={0}>
          <Text color={themeColors.primary} bold>
            {WELCOME_TITLE}
          </Text>
          <Text color={themeColors.dim}>{WELCOME_TAGLINE}</Text>
          <Text> </Text>
          <Text color={themeColors.dim}>{WELCOME_TIP}</Text>
        </Box>
      </Box>
    </Box>
  );
}

export function Welcome(): React.ReactNode {
  const currentMessages = useScheduleState(messages);
  const currentResponseText = useScheduleState(responseText);
  const currentPendingInputs = useScheduleState(pendingInputs);
  const { columns, rows } = useTerminalSize();

  if (hasWelcomeContent(currentMessages, currentResponseText, currentPendingInputs)) return null;

  return <WelcomeView columns={columns} rows={rows} />;
}

export const WelcomeUI = { renderFn: Welcome };
