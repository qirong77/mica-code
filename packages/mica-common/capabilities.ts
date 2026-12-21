/**
 * 会话级能力选择（skills / tools / MCP servers）。
 *
 * 默认记录被关掉的名字。默认不注入的 skill 额外记录显式开启项，避免已保存的
 * 选择把后来安装的按需 skill 也打开。界面使用结合当前目录解析后的 disabledSkills。
 */
export type CapabilitySelection = {
  version: 1;
  disabledSkills: string[];
  enabledSkills?: string[];
  disabledTools: string[];
  disabledMcpServers: string[];
};

export const CAPABILITY_SELECTION_VERSION = 1;

export function emptyCapabilitySelection(): CapabilitySelection {
  return { version: CAPABILITY_SELECTION_VERSION, disabledSkills: [], disabledTools: [], disabledMcpServers: [] };
}

function normalizeNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** 解析任意持久化值，缺失或损坏时沿用各能力的默认值。 */
export function normalizeCapabilitySelection(value: unknown): CapabilitySelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyCapabilitySelection();
  const record = value as Partial<CapabilitySelection>;
  const disabledSkills = normalizeNameList(record.disabledSkills);
  const enabledSkills = normalizeNameList(record.enabledSkills).filter((name) => !disabledSkills.includes(name));
  return {
    version: CAPABILITY_SELECTION_VERSION,
    disabledSkills,
    ...(enabledSkills.length ? { enabledSkills } : {}),
    disabledTools: normalizeNameList(record.disabledTools),
    disabledMcpServers: normalizeNameList(record.disabledMcpServers),
  };
}

export function cloneCapabilitySelection(selection: CapabilitySelection): CapabilitySelection {
  return {
    version: CAPABILITY_SELECTION_VERSION,
    disabledSkills: [...selection.disabledSkills],
    ...(selection.enabledSkills?.length ? { enabledSkills: [...selection.enabledSkills] } : {}),
    disabledTools: [...selection.disabledTools],
    disabledMcpServers: [...selection.disabledMcpServers],
  };
}

export type CapabilityKind = 'skills' | 'tools' | 'mcpServers';

type DisabledListKey = 'disabledSkills' | 'disabledTools' | 'disabledMcpServers';

const DISABLED_KEY: Record<CapabilityKind, DisabledListKey> = {
  skills: 'disabledSkills',
  tools: 'disabledTools',
  mcpServers: 'disabledMcpServers',
};

export function isCapabilityEnabled(selection: CapabilitySelection, kind: CapabilityKind, name: string): boolean {
  return !selection[DISABLED_KEY[kind]].includes(name);
}

export function setCapabilityEnabled(
  selection: CapabilitySelection,
  kind: CapabilityKind,
  name: string,
  enabled: boolean,
): CapabilitySelection {
  const key = DISABLED_KEY[kind];
  const current = new Set(selection[key]);
  if (enabled) current.delete(name);
  else current.add(name);
  return { ...cloneCapabilitySelection(selection), [key]: [...current] } as CapabilitySelection;
}

export function setAllCapabilitiesEnabled(
  selection: CapabilitySelection,
  kind: CapabilityKind,
  names: string[],
  enabled: boolean,
): CapabilitySelection {
  const key = DISABLED_KEY[kind];
  const current = new Set(selection[key]);
  for (const name of names) {
    if (enabled) current.delete(name);
    else current.add(name);
  }
  return { ...cloneCapabilitySelection(selection), [key]: [...current] } as CapabilitySelection;
}

export function capabilityCounts(
  selection: CapabilitySelection,
  kind: CapabilityKind,
  names: string[],
): { enabled: number; total: number } {
  const disabled = new Set(selection[DISABLED_KEY[kind]]);
  return { enabled: names.filter((name) => !disabled.has(name)).length, total: names.length };
}

export function isCapabilitySelectionEmpty(selection: CapabilitySelection): boolean {
  return (
    selection.disabledSkills.length === 0 &&
    !selection.enabledSkills?.length &&
    selection.disabledTools.length === 0 &&
    selection.disabledMcpServers.length === 0
  );
}

export function capabilitySelectionEquals(a: CapabilitySelection, b: CapabilitySelection): boolean {
  const same = (left: string[], right: string[]) => {
    if (left.length !== right.length) return false;
    const sortedLeft = [...left].sort();
    const sortedRight = [...right].sort();
    return sortedLeft.every((name, index) => name === sortedRight[index]);
  };
  return (
    same(a.disabledSkills, b.disabledSkills) &&
    same(a.enabledSkills ?? [], b.enabledSkills ?? []) &&
    same(a.disabledTools, b.disabledTools) &&
    same(a.disabledMcpServers, b.disabledMcpServers)
  );
}
