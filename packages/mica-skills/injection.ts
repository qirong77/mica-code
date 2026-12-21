import type { CapabilitySelection } from '@packages/mica-common/capabilities.js';
import type { Skill } from './types.js';

type Catalog = readonly Pick<Skill, 'name' | 'defaultInject'>[];

/** 合并当前生效目录与用户选择。只影响提示词索引，不改注册表和补全。 */
export function disabledForPrompt(
  skills: Catalog,
  selection: Pick<CapabilitySelection, 'disabledSkills' | 'enabledSkills'>,
): string[] {
  const disabled = new Set(selection.disabledSkills);
  const enabled = new Set(selection.enabledSkills);
  for (const skill of skills) {
    if (skill.defaultInject === false && !enabled.has(skill.name)) disabled.add(skill.name);
  }
  return [...disabled];
}

/** 将能力页的完整开关列表写回为覆盖项，保留其它宿主或暂未加载的插件的选择。 */
export function injectionOverrides(skills: Catalog, disabledSkills: string[] | undefined, previous: CapabilitySelection) {
  if (!disabledSkills) return { disabledSkills: previous.disabledSkills, enabledSkills: previous.enabledSkills };
  const disabled = new Set(disabledSkills);
  const enabled = new Set(previous.enabledSkills);
  for (const skill of skills) {
    if (skill.defaultInject !== false) continue;
    if (disabled.delete(skill.name)) enabled.delete(skill.name);
    else enabled.add(skill.name);
  }
  return { disabledSkills: [...disabled], enabledSkills: [...enabled] };
}
