import { escapePromptXml, wrapPromptXml } from '@packages/mica-common/promptXml.js';
import { orderPromptSections, type PromptControls, type PromptSectionSnapshot } from '@packages/mica-common/promptControls.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { micaSkills, type Skill } from '@packages/mica-skills/index.js';
import DEFAULT_SYSTEM_PROMPT from './system.md' with { type: 'text' };
import { applyBrandTemplate } from './brandTemplate.js';

export { DEFAULT_ROLE_NAME, getAgentRole, getRolesDirectory, listAgentRoles } from './roles.js';
export type { AgentRole } from './roles.js';

type PromptSection = 'system' | 'role' | 'workspace' | 'project-instructions' | 'context' | 'skills';

const PROJECT_INSTRUCTION_FILES = ['AGENT.md', 'AGENTS.md'] as const;

export type BuildSystemPromptOptions = {
  /** 追加在内置 `<system>` 后面的 `<role>` 正文，同属系统提示词。 */
  rolePrompt?: string;
  /** 读取 AGENT.md 的目录；给一组时每份文档带上来源目录。 */
  cwd?: string | string[];
  now?: Date;
  platform?: NodeJS.Platform;
  shell?: string;
  projectInstructions?: string | null;
  skills?: Skill[];
  promptControls?: PromptControls;
  /**
   * 工作区：同一会话可跨目录工作时，把这些目录列进提示词。
   *
   * 只影响「模型知道有哪些目录」；读不读 AGENT.md 由调用方通过
   * `projectInstructions` 决定（工作区默认不读，见 CLI 的 `workspacePromptOptions`）。
   */
  workspace?: WorkspacePrompt | null;
};

export type WorkspacePrompt = {
  name?: string;
  /** 第一个是主目录（会话 cwd），其余是同属这个工作区的目录。 */
  paths: string[];
};

class SystemPromptBuilder {
  readonly sections: PromptSectionSnapshot[] = [];
  private readonly order: string[] | undefined;

  constructor(options: BuildSystemPromptOptions = {}) {
    this.order = options.promptControls?.order;
    this.append('system', applyBrandTemplate(DEFAULT_SYSTEM_PROMPT), options.promptControls);
    this.append(
      'role',
      options.rolePrompt?.trim() ? applyBrandTemplate(options.rolePrompt) : '',
      options.promptControls,
    );
    // 工作区排在校项目说明前面：先交代「这次可能跨哪些目录」，再放各目录自己的规则。
    // 没有工作区时**不加这一段**（连空段都不留）：不用工作区的人，提示词与段列表逐字不变。
    const workspaceBlock = buildWorkspaceBlock(options.workspace);
    if (workspaceBlock) this.append('workspace', workspaceBlock, options.promptControls);

    const projectInstructions =
      options.projectInstructions === undefined
        ? readProjectInstructions(options.cwd ?? process.cwd())
        : (options.projectInstructions ?? undefined);
    this.append('project-instructions', projectInstructions ?? '', options.promptControls);

    const skills = options.skills ?? micaSkills.getLoaded();
    this.append(
      'skills',
      skills.length > 0
        ? `可用 skills 索引如下。这里只是索引；需要使用时通过 \`skill\` 工具读取完整说明。\n\n${formatSkillsIndex(skills)}`
        : '',
      options.promptControls,
    );

    this.append('context', buildContextBlock(options), options.promptControls);
  }

  append(section: PromptSection, content: string, controls?: PromptControls) {
    const originalContent = content.trim();
    const editable = section !== 'system';
    const override = editable ? controls?.sections[section] : undefined;
    this.sections.push({
      id: section,
      label: section,
      originalContent,
      content: (override?.content ?? originalContent).trim(),
      enabled: !editable || override?.enabled !== false,
      editable,
    });
    return this;
  }

  get value() {
    return orderPromptSections(this.sections, this.order)
      .filter((section) => section.enabled && section.content)
      .map((section) => wrapSection(section.id as PromptSection, section.content))
      .join('\n\n');
  }
}

export function buildSystemPrompt(options: BuildSystemPromptOptions = {}): string {
  return inspectSystemPrompt(options).prompt;
}

/** Build the preview and its source sections in a single pass. */
export function inspectSystemPrompt(options: BuildSystemPromptOptions = {}): {
  prompt: string;
  sections: PromptSectionSnapshot[];
} {
  const builder = new SystemPromptBuilder(options);
  // 对外暴露的快照与拼装结果同序，界面上的排列就是这一轮真正的排列。
  return { prompt: builder.value, sections: orderPromptSections(builder.sections, options.promptControls?.order) };
}

/**
 * skills 索引正文（不含 `<skills>` 包裹）。
 *
 * 替换了系统提示词的隔离子代理也要拿到与主流程一致的 skills 索引（否则模型不知道
 * 有哪些 skill 可用），所以这段必须只有一份实现。
 */
export function formatSkillsIndex(skills: Skill[] = micaSkills.getLoaded()): string {
  return [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((skill) =>
      [
        `- ${skill.name}: ${skill.description}`,
        skill.whenToUse ? `  when_to_use: ${skill.whenToUse}` : '',
        skill.argumentHint ? `  argument_hint: ${skill.argumentHint}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n');
}

function wrapSection(section: PromptSection, content: string): string {
  return wrapPromptXml(section, content);
}

function readOptionalText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf-8').trim();
  return text.length > 0 ? text : undefined;
}

export function readProjectInstructions(cwd: string | string[] = process.cwd()): string | undefined {
  const dirs = Array.isArray(cwd) ? cwd : [cwd];
  // 只有真的读了多个目录时才标出来源目录：单目录的提示词正文与以前逐字一致。
  const labelDirs = Array.isArray(cwd) && dirs.length > 1;
  const found = dirs.flatMap((dir) =>
    PROJECT_INSTRUCTION_FILES.flatMap((name) => {
      const content = readOptionalText(join(dir, name));
      return content ? [{ name, dir, content }] : [];
    }),
  );
  if (found.length === 0) return undefined;
  return found
    .map(({ name, dir, content }) =>
      wrapPromptXml('document', escapePromptXml(content), labelDirs ? { source: name, dir } : { source: name }),
    )
    .join('\n\n');
}

function buildWorkspaceBlock(workspace: BuildSystemPromptOptions['workspace']): string {
  const paths = (workspace?.paths ?? [])
    .map((path) => (typeof path === 'string' ? path.trim() : ''))
    .filter(Boolean);
  if (paths.length === 0) return '';
  const name = workspace?.name?.trim();
  return [
    name ? `# 工作区「${name}」` : '# 工作区',
    '这些目录同属一个工作区，可以跨目录读取与修改：',
    ...paths.map((path, index) => `- ${path}${index === 0 ? '（主目录）' : ''}`),
  ].join('\n');
}

function buildContextBlock(options: BuildSystemPromptOptions = {}): string {
  const now = options.now ?? new Date();
  return [
    `# 环境信息`,
    `- 当前工作目录: ${options.cwd ?? process.cwd()}`,
    `- 当前时间: ${formatCurrentMonth(now)}`,
    `- 操作系统: ${options.platform ?? process.platform}`,
    `- Shell: ${options.shell ?? process.env.SHELL ?? 'unknown'}`,
  ].join('\n');
}

function formatCurrentMonth(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}
