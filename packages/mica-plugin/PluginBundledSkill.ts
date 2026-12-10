import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import type { Skill } from '@packages/mica-skills/types.js';
import type { PluginContext } from './PluginContext.js';
import type { PluginSkillRegistration } from './PluginDesktop.js';

/**
 * 随包 skill：把内嵌的正文写到 `$MICA_HOME/<dirName>/SKILL.md`，再注册进运行期 skill 表。
 *
 * 为什么不用清单 `skills`：官方插件编进单二进制之后没有插件目录（`MicaPlugin.root` 是
 * undefined），清单里那串相对路径读不到正文。正文用 `import … with { type: 'text' }`
 * 内嵌、装配时落盘，两条要求才同时成立——`skill` 工具读得到正文，`/` 补全插入的
 * `baseDir/SKILL.md` 也真的存在（文件不在的 skill 不会进补全列表）。
 *
 * 内容没变就不动文件：那是模型会直接打开的稳定位置，不该每次启动都换一次 mtime。
 */
export type BundledSkillResult = {
  /** 落盘目录，也是注册时用的 `baseDir`。 */
  dir: string;
  /** 解析自 frontmatter 的元数据；`content` 是去掉 frontmatter 的正文。 */
  skill: Skill;
  registration: PluginSkillRegistration;
};

export function registerBundledSkill(
  ctx: PluginContext,
  options: { dirName: string; markdown: string },
): BundledSkillResult {
  const dir = join(ctx.paths?.config || resolveMicaHome(), options.dirName);
  const file = join(dir, 'SKILL.md');
  let current: string | undefined;
  try {
    current = existsSync(file) ? readFileSync(file, 'utf-8') : undefined;
  } catch {
    current = undefined;
  }
  if (current !== options.markdown) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, options.markdown, 'utf-8');
  }

  const parsed = micaSkills.parseMarkdown(options.markdown);
  const skill: Skill = {
    name: parsed.name || options.dirName,
    description: parsed.description || parsed.name || options.dirName,
    whenToUse: parsed.whenToUse,
    argumentHint: parsed.argumentHint,
    content: parsed.content,
    baseDir: dir,
  };
  return { dir, skill, registration: ctx.skills.register(skill) };
}
