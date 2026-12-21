import { isRecord } from '@packages/mica-common/guards.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import type { Skill } from '@packages/mica-skills/types.js';
import { PLUGIN_STATE_FILE, readDisabledPluginIds } from './PluginState.js';

/**
 * 内置 skill 的磁盘索引：`$MICA_HOME/plugin-skills/<pluginId>.json`。
 *
 * 插件注册的 skill 只活在跑插件的那个进程里（会话 app-server / TUI），而「列出可用能力」
 * 的宿主往往不是它——桌面运行时给输入框做 `/` 补全时不能为了两个名字去冷启动一个会话
 * 进程。所以在插件注册时顺带落一份索引：写的是注册成功、真正生效的那几条，读的人只是
 * 扫描，不 setup 任何插件。
 *
 * 一个插件一份文件，不做全局合并：多个进程（TUI、每会话一个 app-server）会各写一遍，
 * 只要各写各的 id 就不会互相覆盖。
 */

export const PLUGIN_SKILLS_DIR = 'plugin-skills';

const INDEX_VERSION = 2;
const MAX_SKILLS = 200;

export type PublishedPluginSkill = {
  pluginId: string;
  name: string;
  description: string;
  defaultInject?: boolean;
  /** `SKILL.md` 的绝对路径：补全插入的就是它，模型据此读全文。 */
  path: string;
  /** 只对这些会话角色可见；空数组 = 所有角色。 */
  roles: string[];
};

type PluginSkillsOptions = {
  /** `$MICA_HOME`；省略时按品牌默认目录解析。 */
  configDir?: string;
  /** 读的一方所在的会话角色：条目声明了角色时按它过滤。 */
  role?: string;
  /** 清单声明 `defaultDisabled` 的插件 id：未显式启用时按停用处理。 */
  defaultDisabled?: readonly string[];
};

/** 待写进索引的一条：skill 本身 + 它属于哪些会话角色（空数组 = 所有角色）。 */
export type PluginSkillPublishEntry = {
  skill: Skill;
  roles?: readonly string[];
};

export function resolvePluginSkillsDir(options: PluginSkillsOptions = {}): string {
  return join(options.configDir || resolveMicaHome(), PLUGIN_SKILLS_DIR);
}

/**
 * 会话角色名：空/非字符串一律当 `default`（与 `desktop.panel.roles` 的判定同一套）。
 */
function normalizeRole(role: unknown): string {
  return String(typeof role === 'string' ? role : '').trim() || 'default';
}

/** 条目声明的角色：去空、去重；`null` = 这份数据没有这个字段（旧形态，不再支持）。 */
function readRoles(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const roles = [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
  return roles;
}

/**
 * 插件 id 允许 `user.` 前缀与点号，但不允许路径分隔符；开头的点要削掉，否则文件名
 * 变成隐藏文件，扫描时按临时文件跳过。
 */
function indexFileName(pluginId: string): string {
  const safe = pluginId
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return safe ? `${safe}.json` : '';
}

/**
 * 写入某个插件的内置 skill 索引。
 *
 * 传空列表等于删除：插件把 skill 摘干净了，索引也不该留着一份谁都不知道的旧名字。
 * 返回索引路径（没写成返回 null）。
 */
export function publishPluginSkills(
  pluginId: string,
  entries: readonly PluginSkillPublishEntry[],
  options: PluginSkillsOptions = {},
): string | null {
  const fileName = indexFileName(pluginId);
  if (!fileName) return null;
  const dir = resolvePluginSkillsDir(options);
  const path = join(dir, fileName);

  const byName = new Map<string, Omit<PublishedPluginSkill, 'pluginId'>>();
  for (const entry of entries) {
    const skill = entry?.skill;
    const name = String(skill?.name ?? '').trim();
    if (!name || byName.has(name)) continue;
    // 正文必须落盘：补全插入的是 `SKILL.md` 的绝对路径，插件只把内容放在内存里
    // 的话读不到文件，列出来反而误导。
    const skillPath = join(skill.baseDir, 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    byName.set(name, {
      name,
      description: String(skill.description ?? '').trim(),
      ...(skill.defaultInject === false ? { defaultInject: false } : {}),
      path: skillPath,
      // 角色是**这条 skill 属于谁**的事实，写进索引才能让读索引的宿主（桌面端输入框
      // `/` 补全）按自己那个会话的角色过滤——skill 只活在注册它的进程里，索引却是全局的。
      roles: [...new Set((entry.roles ?? []).map((role) => String(role ?? '').trim()).filter(Boolean))],
    });
    if (byName.size >= MAX_SKILLS) break;
  }

  if (byName.size === 0) {
    rmSync(path, { force: true });
    return null;
  }

  const payload = {
    version: INDEX_VERSION,
    pluginId: pluginId.trim(),
    skills: [...byName.values()],
  };
  try {
    mkdirSync(dir, { recursive: true });
    // 同目录临时文件再改名：读的一方（另一个进程）永远看不到半份 JSON。
    const temporary = join(dir, `.${fileName}.${process.pid}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
    renameSync(temporary, path);
  } catch {
    return null;
  }
  return path;
}

/**
 * 扫描全部插件发布的内置 skill。
 *
 * 读的时候才过滤，写的时候不清理，因为「哪个插件停用了」是随时会变的状态，而索引文件
 * 只在那个插件被 setup 时才刷新：停用后没人再写它，只能靠这里按 `plugins-state.json`
 * 剔除。正文文件已不存在的条目同样丢掉（插件被删掉时不会有人来删它的索引）。
 *
 * 角色同理、也在读的时候过滤：只对某些角色生效的 skill（插件带角色门槛）由调用方传入
 * 自己那个会话的角色，索引里记着它属于谁。一个插件一份文件、多个角色的会话共用它，
 * 写在读的一侧才不会让后注册的那次覆盖掉前一个角色的可见性。
 */
export function readPublishedPluginSkills(options: PluginSkillsOptions = {}): PublishedPluginSkill[] {
  const dir = resolvePluginSkillsDir(options);
  if (!existsSync(dir)) return [];

  const configDir = options.configDir || resolveMicaHome();
  const disabled = readDisabledPluginIds({
    path: join(configDir, PLUGIN_STATE_FILE),
    defaultDisabled: options.defaultDisabled,
  });
  const role = normalizeRole(options.role);
  const skills: PublishedPluginSkill[] = [];
  const seen = new Set<string>();

  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }

  for (const file of files.sort()) {
    if (!file.endsWith('.json') || file.startsWith('.')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), 'utf-8'));
    } catch {
      continue;
    }
    // 版本对不上就是旧形态，不再支持：索引是可重建的缓存，插件下次注册会整份重写。
    if (!isRecord(parsed) || parsed.version !== INDEX_VERSION || !Array.isArray(parsed.skills)) {
      continue;
    }
    const pluginId = typeof parsed.pluginId === 'string' ? parsed.pluginId.trim() : '';
    if (!pluginId || disabled.has(pluginId)) continue;

    for (const entry of parsed.skills) {
      if (!isRecord(entry)) continue;
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const path = typeof entry.path === 'string' ? entry.path : '';
      if (!name || !path || seen.has(name) || !existsSync(path)) continue;
      const roles = readRoles(entry.roles);
      if (!roles) continue;
      if (roles.length > 0 && !roles.includes(role)) continue;
      seen.add(name);
      skills.push({
        pluginId,
        name,
        description: typeof entry.description === 'string' ? entry.description : '',
        ...(entry.defaultInject === false ? { defaultInject: false } : {}),
        path,
        roles,
      });
    }
  }

  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 把清单 `skills` 声明的目录读成 skill。
 *
 * 一个路径两种读法：目录里直接有 `SKILL.md` → 那是一条 skill；否则当容器，扫它下面一层
 * 子目录。这样「一个插件带一条 skill」（`["."]` 或 `["skills/my-skill"]`）与「带一组」
 * （`["skills"]`）都只用同一条配置写出来，不必为两种规模发明两种字段。
 *
 * 读不到的一律跳过并回一条原因：插件目录被挪走、`SKILL.md` 写坏，都该在配置页显示成
 * 一条状态，而不是让插件带着半个能力安静启动。
 */
export function loadManifestSkills(
  root: string,
  dirs: readonly string[],
): { skills: Skill[]; problems: string[] } {
  const skills: Skill[] = [];
  const problems: string[] = [];
  for (const relative of dirs) {
    const target = join(root, relative);
    if (!existsSync(target)) {
      problems.push(`${relative}：目录不存在`);
      continue;
    }
    const single = readSkillDir(target);
    if (single) {
      skills.push(single);
      continue;
    }
    let children: string[] = [];
    try {
      children = readdirSync(target, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(target, entry.name));
    } catch {
      problems.push(`${relative}：读不到目录内容`);
      continue;
    }
    const found = children
      .map((child) => readSkillDir(child))
      .filter((skill): skill is Skill => skill !== null);
    if (found.length === 0) problems.push(`${relative}：下面没有找到 SKILL.md`);
    skills.push(...found);
  }
  return { skills, problems };
}

function readSkillDir(dir: string): Skill | null {
  const loaded = micaSkills.loadDir(dir);
  return loaded && loaded.name.trim() ? loaded : null;
}
