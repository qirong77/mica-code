import { readWorkspaces, workspaceForCwd } from '@packages/mica-config/workspaces.js';
import type { Workspace } from '@packages/mica-config/workspaces.js';
import { micaAgent } from '@packages/mica-agent/index.js';
import type { WorkspacePrompt } from '@packages/mica-agent/prompt/index.js';

/**
 * 会话 cwd → 工作区提示词选项。
 *
 * 绑定规则只有一条：会话 cwd 等于某个工作区的**主目录**，这条会话就按那个工作区运行。
 * 于是提示词里能列出全部目录，AGENT.md 的开关也有了唯一的判定处，而会话快照、云端
 * 协议都不用加字段。
 *
 * 工作区文件坏了（手改 JSON、盘上被截断）不能让一轮对话起不来：这时按「没有工作区」
 * 处理（正常读 AGENT.md），错误由桌面端的配置界面去说。
 */
export type WorkspacePromptOptions = {
  workspace: WorkspacePrompt;
  projectInstructions: string | null;
};

export function readWorkspaceForCwd(cwd = process.cwd()): Workspace | null {
  try {
    return workspaceForCwd(readWorkspaces(), cwd);
  } catch {
    return null;
  }
}

export function workspacePromptOptions(cwd = process.cwd()): WorkspacePromptOptions | undefined {
  const workspace = readWorkspaceForCwd(cwd);
  if (!workspace) return undefined;
  return {
    workspace: { name: workspace.name, paths: workspace.paths },
    // 工作区默认不读 AGENT.md：用户配了默认 prompt 时，目录里那份旧规则不再抢话。
    projectInstructions: workspace.readProjectInstructions
      ? (micaAgent.readProjectInstructions(workspace.paths) ?? null)
      : null,
  };
}
