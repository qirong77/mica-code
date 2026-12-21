# mica-skills

`mica-skills` 负责加载用户和项目自定义 skills。Skill 以目录形式存放，每个 skill 目录下需要包含 `SKILL.md`。

用户级默认扫描 `~/.mica/skills`，可通过 `MICA_HOME` 覆盖。项目级扫描当前 cwd 下的 `.mica/skills`、`.agents/skills`、`.deveco/skills` 和 `.agent_context/skills`；未设置 `MICA_HOME` 时还共享扫描 `~/.agents/skills` 与 `~/.config/deveco/skills`。

## 主要能力

- 获取当前已加载 skills：`micaSkills.getLoaded()`。
- `micaSkills.disabledForPrompt(skills, selection)` 返回从提示词索引隐藏的名字。`micaSkills.injectionOverrides(skills, disabledSkills, previous)` 将能力页选择还原为 `disabledSkills` 和 `enabledSkills` 覆盖项。
- 获取带插件归属的生效目录：`micaSkills.getCatalog()`，在原 Skill 字段上增加可选 `pluginId`。归属来自实际 runtime 注册对象，磁盘同名覆盖与插件卸载后不会保留过期归属。
- 重新扫描并加载 skills：`micaSkills.reload()`。
- 解析 `SKILL.md` frontmatter。
- 为工具系统的 `Skill` 工具提供可用 skill 列表。

## Skill 文件格式

`SKILL.md` 支持简单 frontmatter：

```md
---
name: example
description: Example skill
when_to_use: When an example is needed
argument-hint: [name]
---

Skill instructions...
```

可选的 `default-inject: false` 解析为 `Skill.defaultInject = false`。这类 skill 默认从提示词索引隐藏，仍可通过 `/` 补全、按名加载或在能力设置中开启注入。未声明时默认注入。

## 使用入口

```ts
import { micaSkills } from '../packages/mica-skills/index.js';

const skills = micaSkills.getLoaded();
```

## 设计约束

- 本包只负责扫描、解析和缓存 skills，不执行 skill 内容。
- skill 内容属于用户数据，调用方需要按工具安全策略处理。
- reload 应尽量保持失败隔离，单个无效 skill 不应影响其他 skill 加载。

## 目录说明

- `loadSkills.ts`：扫描目录、解析 frontmatter、缓存和刷新 skills。
- `injection.ts` 负责合并技能默认值与用户的注入选择。
- `types.ts`：Skill 类型定义。
- `loadSkills.test.ts`：skills 加载行为测试。
- `index.ts`：公共 API 聚合导出。
