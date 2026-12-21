import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeCapabilitySelection } from '@packages/mica-common/capabilities.js';
import { micaConfig } from '@packages/mica-config/index.js';
import { micaMcp } from '@packages/mica-mcp/index.js';
import { parsePluginManifest } from '@packages/mica-plugin/PluginManifest.js';
import { loadManifestSkills, readPublishedPluginSkills } from '@packages/mica-plugin/PluginSkills.js';
import { officialDefaultDisabledPluginIds } from '@packages/mica-official-plugins/manifests.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import { micaTools, readToolCatalogProjection } from '@packages/mica-tools/index.js';
import type { ConfigWebCapabilityDefaults, ConfigWebPluginsDetails } from '../shared/types.js';
import { getConfigRootPath } from './paths.js';
import { getPluginsDetails } from './plugins.js';
import { rethrowConfigWriteError } from './configFiles.js';

type CatalogSkill = ConfigWebCapabilityDefaults['skills'][number] & { defaultInject?: boolean };

/** 读写默认注入开关共用同一份磁盘与插件目录，无需启动会话。 */
function readSkillCatalog(plugins: ConfigWebPluginsDetails['plugins']): CatalogSkill[] {
  const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  const skills: CatalogSkill[] = micaSkills.getLoaded().map((skill) => ({
    name: skill.name,
    description: skill.description,
    defaultInject: skill.defaultInject,
    path: join(skill.baseDir, 'SKILL.md'),
  }));
  const pluginSkills: CatalogSkill[] = readPublishedPluginSkills({
    configDir: getConfigRootPath(),
    defaultDisabled: officialDefaultDisabledPluginIds,
  })
    .filter((skill) => {
      const plugin = pluginById.get(skill.pluginId);
      return plugin && plugin.state !== 'disabled';
    })
    .map((skill) => ({
      name: skill.name,
      description: skill.description,
      defaultInject: skill.defaultInject,
      pluginId: skill.pluginId,
      path: skill.path,
    }));

  // 首次打开配置页时插件可能从未装配过；用户插件的清单技能不依赖发布索引。
  for (const plugin of plugins) {
    if (plugin.source !== 'user' || plugin.state === 'disabled') continue;
    try {
      const parsed = parsePluginManifest(JSON.parse(readFileSync(plugin.manifestFile, 'utf-8')));
      if (!parsed.ok) continue;
      for (const skill of loadManifestSkills(plugin.location, parsed.manifest.skills).skills) {
        pluginSkills.push({
          name: skill.name,
          description: skill.description,
          defaultInject: skill.defaultInject,
          pluginId: plugin.id,
          path: join(skill.baseDir, 'SKILL.md'),
        });
      }
    } catch {
      // 清单损坏的原因已在插件目录里显示，不影响其余能力。
    }
  }

  // 同名磁盘技能优先；同路径则补上插件归属，避免已加载的插件技能被标为用户技能。
  const pluginByPath = new Map(pluginSkills.map((skill) => [skill.path, skill.pluginId]));
  for (const skill of skills) skill.pluginId = pluginByPath.get(skill.path);
  const byName = new Map<string, CatalogSkill>();
  for (const skill of [...skills, ...pluginSkills]) {
    if (!byName.has(skill.name)) byName.set(skill.name, skill);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** CLI 配置页与桌面运行时共用的默认能力目录。插件工具由常驻宿主发布到 plugin-tools.json。 */
export async function getCapabilityDefaultsDetails(): Promise<ConfigWebCapabilityDefaults> {
  const defaults = micaConfig.readCapabilityDefaults();
  const mcpConfig = await micaMcp.loadConfig().catch(() => ({}));
  const { plugins } = getPluginsDetails();
  const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  const skills = readSkillCatalog(plugins);
  const tools: ConfigWebCapabilityDefaults['tools'] = micaTools
    .getCatalog()
    .filter((tool) => tool.source !== 'mcp')
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      readOnly: tool.readOnly,
      parameters: tool.parameters,
      group: tool.group,
      pluginId: tool.group?.key.startsWith('plugin:') ? tool.group.key.slice('plugin:'.length) : undefined,
      source: tool.source,
      inputSchema: tool.inputSchema,
    }));
  // 宿主没装配的插件工具只能来自投影：注册表不在这个进程里，静态表也不为插件业务工具逐条维护。
  const knownTools = new Set(tools.map((tool) => tool.name));
  for (const entry of readToolCatalogProjection(getConfigRootPath())) {
    if (knownTools.has(entry.name)) continue;
    const pluginId = entry.pluginId;
    if (!pluginId) continue;
    const plugin = pluginById.get(pluginId);
    if (!plugin || plugin.state === 'disabled') continue;
    knownTools.add(entry.name);
    tools.push({
      name: entry.name,
      description: entry.description,
      readOnly: entry.readOnly,
      parameters: entry.parameters,
      group: entry.group ?? { key: `plugin:${pluginId}`, label: plugin.name },
      pluginId,
      source: 'builtin',
    });
  }
  return {
    skills,
    tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
    mcpServers: Object.keys(mcpConfig).sort((a, b) => a.localeCompare(b)),
    plugins: plugins.map(({ id, name, description, state, source, loadStatus, error }) => ({
      id,
      name,
      description,
      state,
      source,
      loadStatus,
      error,
    })),
    disabledSkills: micaSkills.disabledForPrompt(skills, defaults),
    disabledTools: defaults.disabledTools,
    disabledMcpServers: defaults.disabledMcpServers,
  };
}

export async function writeCapabilityDefaults(input: {
  disabledSkills?: unknown;
  disabledTools?: unknown;
  disabledMcpServers?: unknown;
}): Promise<ConfigWebCapabilityDefaults> {
  const selection = normalizeCapabilitySelection(input);
  const disabledSkills = Array.isArray(input.disabledSkills) ? selection.disabledSkills : undefined;
  const skills = readSkillCatalog(getPluginsDetails().plugins);
  micaConfig.updateCapabilityDefaults({
    ...selection,
    ...micaSkills.injectionOverrides(skills, disabledSkills, micaConfig.readCapabilityDefaults()),
  });
  await micaConfig.flushWrites().catch(rethrowConfigWriteError);
  return getCapabilityDefaultsDetails();
}
