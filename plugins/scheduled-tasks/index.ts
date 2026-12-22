import { registerBundledSkill, type PluginContext } from '@packages/mica-plugin/index.js';
import { ScheduledTaskCreateTool } from './tools.js';
import SKILL_MD from './skill/SKILL.md' with { type: 'text' };

/** 会话只保存任务，调度与运行仍由桌面运行时唯一负责。 */
export default function setup(ctx: PluginContext): void {
  if (!ctx.data || !ctx.tools) return;
  const { skill, registration } = registerBundledSkill(ctx, { dirName: 'scheduled-tasks', markdown: SKILL_MD });
  if (registration.skipped.length) return;
  ctx.tools.register(new ScheduledTaskCreateTool(ctx.data), { icon: '⏰', skill: skill.name, primaryAgentOnly: true });
}
