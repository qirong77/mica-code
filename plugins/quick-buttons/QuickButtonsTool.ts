import { isRecord } from '@packages/mica-common/guards.js';
import { MicaTool, type ToolInput } from '@packages/mica-tools/index.js';
import {
  QUICK_BUTTON_DESCRIPTION_MAX,
  QUICK_BUTTON_LABEL_MAX,
  QUICK_BUTTON_LIMIT,
  formatQuickButtons,
  replaceQuickButtons,
  type QuickButton,
  type QuickButtonInput,
} from './buttons.js';

/**
 * `quick_buttons`：把这一轮要用户点的几个链接放到输入框上方。
 *
 * 一件事，一个形状：一次调用给出**整排**按钮（空数组 = 收起）。没有 list / add / remove
 * 这类分动作——模型心里本来就是「这一轮需要这几件事」，逐条改会让用户看到按钮一个一个
 * 往下掉；而当前这一排每次都在工具结果里回给它，不需要另开一次调用来读。
 *
 * 按钮是给**用户**点的，不是模型另一次「自动执行」的入口：它只打开一个地址，不做别的事。
 */

export const QUICK_BUTTONS_TOOL_NAME = 'quick_buttons';

const DESCRIPTION = [
  'Put one row of link buttons above the user\'s message box for the current session (desktop app); in the CLI the same buttons come back as plain links.',
  'A button is one click the user would otherwise do by hand: copy a URL, switch to the browser, paste it. Nothing else — buttons never run commands, submit, delete or publish anything, and they are not a todo list.',
  'Pass the whole row every time; it replaces the previous one, and an empty array takes the row away when the task changed.',
  `Each button needs \`label\` (at most ${QUICK_BUTTON_LABEL_MAX} characters, an action like "看报告"), \`url\` (http/https) and optional \`description\` — the one line shown when the user hovers, saying what the page is. Keep it short: it is a tooltip, not a summary.`,
  `At most ${QUICK_BUTTON_LIMIT} buttons: three is usually enough, and anything beyond that the user has to read before they can click.`,
  'Generated files and reports still belong in the reply — only put a button up when there is a page worth opening. Do not dump the whole list back to the user afterwards; one short sentence is enough.',
  'Buttons belong to this session only: they disappear when the user switches conversations, so nothing here is durable storage.',
].join(' ');

const BUTTON_SCHEMA = {
  type: 'object',
  properties: {
    label: {
      type: 'string',
      description: `Text on the button, at most ${QUICK_BUTTON_LABEL_MAX} characters — an action, not a sentence.`,
    },
    url: { type: 'string', description: 'http/https address the button opens.' },
    description: {
      type: 'string',
      description: `One line shown on hover, at most ${QUICK_BUTTON_DESCRIPTION_MAX} characters: what this page is / what clicking it shows.`,
    },
    id: {
      type: 'string',
      description:
        'Stable id (lowercase letters, digits, dot, underscore, dash). Optional: it is derived from the label, and only matters when the same button should keep its identity across updates.',
    },
  },
  required: ['label', 'url'],
  additionalProperties: false,
};

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    buttons: {
      type: 'array',
      description: `The complete row (at most ${QUICK_BUTTON_LIMIT}); it replaces whatever is up there now. Pass [] to take the row away.`,
      items: BUTTON_SCHEMA,
    },
  },
  required: ['buttons'],
  additionalProperties: false,
};

export type QuickButtonsStore = {
  read(): QuickButton[];
  write(buttons: QuickButton[]): void;
};

export class QuickButtonsTool extends MicaTool {
  icon = '🔘';

  constructor(
    private readonly store: QuickButtonsStore,
    private readonly options: { desktop: boolean },
  ) {
    super(QUICK_BUTTONS_TOOL_NAME, DESCRIPTION, INPUT_SCHEMA, {
      // 写的是会话快照：会让这一排按钮变，不是只读调用。
      readOnly: false,
    });
  }

  async execute(input: ToolInput): Promise<string> {
    const inputs = readButtons(input);
    const next = replaceQuickButtons(inputs);
    this.store.write(next);
    const summary = next.length === 0 ? '已收起快捷按钮。' : `已换成 ${next.length} 个快捷按钮。`;
    return `${summary}\n\n${formatQuickButtons(next, this.options)}`;
  }

  onToolUseDisplayText(input: ToolInput): string {
    const count = Array.isArray(input.buttons) ? input.buttons.length : 0;
    if (count === 0) return 'Removing quick buttons';
    return `Placing ${count} quick button${count === 1 ? '' : 's'}`;
  }
}

function readButtons(input: ToolInput): QuickButtonInput[] {
  const value = input.buttons;
  if (!Array.isArray(value)) {
    throw new Error('buttons 需要一整排按钮（每个至少给 label 与 url）；要收起这一排就传空数组');
  }
  return value.map((entry) => (isRecord(entry) ? (entry as QuickButtonInput) : {}));
}
