import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicaTool } from '../MicaTool.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import { ToolSkill } from '../ToolSkill.js';
import {
  executeTool,
  getToolDefinitions,
  getToolGateSkill,
  registerRuntimeTool,
  unregisterRuntimeTools,
} from '../registry.js';

/**
 * 门控工具：会话里读过那条 skill 之后，工具才进工具列表。
 *
 * 注册表只回答「这条工具归哪条 skill」，判定在会话侧（`AgentRuntime` 的过滤里）；
 * 这里锁住的是两边约定：注册时记下归属、`skill` 工具执行时回调宿主、被挡住时的话说得
 * 清楚到模型能自己恢复。
 */

class GatedTool extends MicaTool {
  constructor(name = 'gated_tool') {
    super(name, 'gated tool', { type: 'object', properties: {} });
  }

  async execute(): Promise<string> {
    return 'ok';
  }

  onToolUseDisplayText(): string {
    return 'gated';
  }
}

describe('skill-gated plugin tools', () => {
  afterEach(() => {
    unregisterRuntimeTools();
    vi.restoreAllMocks();
  });

  it('reports the skill a runtime tool is gated behind', () => {
    registerRuntimeTool(new GatedTool(), { skill: 'gated-skill' });
    registerRuntimeTool(new GatedTool('open_tool'));

    expect(getToolGateSkill('gated_tool')).toBe('gated-skill');
    expect(getToolGateSkill('open_tool')).toBeUndefined();
    expect(getToolGateSkill('missing_tool')).toBeUndefined();
  });

  it('keeps the tool registered so the capability catalog still lists it', () => {
    registerRuntimeTool(new GatedTool(), { skill: 'gated-skill' });
    // 门控只影响「进不进本轮请求」，不是反注册：能力面板与图标投影照样能看到它。
    expect(getToolDefinitions().some((tool) => tool.name === 'gated_tool')).toBe(true);
  });

  it('tells the model which skill opens a blocked tool', async () => {
    registerRuntimeTool(new GatedTool(), { skill: 'gated-skill' });
    const result = await executeTool('gated_tool', {}, undefined, () => false);
    expect(result).toContain('gated-skill');
    expect(result).toContain('skill 工具加载');
  });

  it('marks the skill as loaded on the session when the skill tool runs', async () => {
    const content = '---\nname: gated-skill\ndescription: 门控测试\n---\n\n正文';
    vi.spyOn(micaSkills, 'getLoaded').mockReturnValue([
      { name: 'gated-skill', description: '门控测试', content, baseDir: '/tmp/gated-skill' },
    ]);
    const markSkillLoaded = vi.fn();

    const result = await new ToolSkill().execute(
      { skill: 'gated-skill' },
      { context: { agent: { markSkillLoaded } } },
    );

    expect(markSkillLoaded).toHaveBeenCalledWith('gated-skill');
    expect(String(result)).toContain('门控测试');
  });

  it('does not require a gate-aware host', async () => {
    vi.spyOn(micaSkills, 'getLoaded').mockReturnValue([
      { name: 'gated-skill', description: '门控测试', content: '正文', baseDir: '/tmp/gated-skill' },
    ]);
    // 没有 markSkillLoaded 的宿主（老宿主 / 测试）照常返回正文，不抛错。
    await expect(new ToolSkill().execute({ skill: 'gated-skill' }, {})).resolves.toContain('正文');
  });
});
