export const AUTOMATION_DATA_VERSION = 1;
export const MAX_AUTOMATIONS = 24;
export const MAX_RUNS = 40;
export const MAX_NAME_LENGTH = 64;
export const MAX_PROMPT_LENGTH = 8000;

export type AutomationStatus = 'sent' | 'error';

export type Automation = {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
  runCount: number;
};

export type AutomationRun = {
  id: string;
  automationId: string;
  at: number;
  status: AutomationStatus;
  message: string;
};

export type AutomationData = {
  version: typeof AUTOMATION_DATA_VERSION;
  automations: Automation[];
  runs: AutomationRun[];
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function idOf(prefix: string): string {
  const random = globalThis.crypto?.randomUUID?.();
  return `${prefix}_${random || `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`}`;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeAutomation(raw: unknown): Automation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const name = text(value.name).slice(0, MAX_NAME_LENGTH);
  const prompt = typeof value.prompt === 'string' ? value.prompt.trim().slice(0, MAX_PROMPT_LENGTH) : '';
  const id = text(value.id).slice(0, 100);
  if (!id || !name || !prompt) return null;
  const createdAt = numberOr(value.createdAt, Date.now());
  const updatedAt = numberOr(value.updatedAt, createdAt);
  const lastRunAt =
    value.lastRunAt === null || value.lastRunAt === undefined ? null : numberOr(value.lastRunAt, 0) || null;
  return {
    id,
    name,
    prompt,
    enabled: value.enabled !== false,
    createdAt,
    updatedAt,
    lastRunAt,
    runCount: Math.max(0, Math.floor(numberOr(value.runCount, 0))),
  };
}

function normalizeRun(raw: unknown): AutomationRun | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id).slice(0, 100);
  const automationId = text(value.automationId).slice(0, 100);
  const message = text(value.message).slice(0, 200);
  if (!id || !automationId || !message) return null;
  return {
    id,
    automationId,
    at: numberOr(value.at, Date.now()),
    status: value.status === 'error' ? 'error' : 'sent',
    message,
  };
}

export function emptyAutomationData(): AutomationData {
  return { version: AUTOMATION_DATA_VERSION, automations: [], runs: [] };
}

/**
 * The plugin data file has one supported shape. A damaged or old shape is an
 * explicit error instead of silently deleting the user's automations.
 */
export function normalizeAutomationData(raw: unknown): AutomationData {
  if (raw == null) return emptyAutomationData();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('自动化数据不是对象');
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== AUTOMATION_DATA_VERSION) {
    throw new Error('自动化数据版本不受支持，请在 Automation 插件中重新创建');
  }
  if (!Array.isArray(value.automations) || !Array.isArray(value.runs)) {
    throw new Error('自动化数据结构损坏');
  }
  const automations = value.automations.map(normalizeAutomation).filter(Boolean) as Automation[];
  const ids = new Set<string>();
  for (const automation of automations) {
    if (ids.has(automation.id)) throw new Error('自动化数据包含重复 id');
    ids.add(automation.id);
  }
  return {
    version: AUTOMATION_DATA_VERSION,
    automations: automations.slice(0, MAX_AUTOMATIONS),
    runs: value.runs.map(normalizeRun).filter(Boolean).slice(0, MAX_RUNS) as AutomationRun[],
  };
}

export function createAutomation(
  input: { name: string; prompt: string; enabled?: boolean },
  at = Date.now(),
): Automation {
  const name = text(input.name).slice(0, MAX_NAME_LENGTH);
  const prompt = text(input.prompt).slice(0, MAX_PROMPT_LENGTH);
  if (!name) throw new Error('自动化名称不能为空');
  if (!prompt) throw new Error('自动化提示词不能为空');
  return {
    id: idOf('automation'),
    name,
    prompt,
    enabled: input.enabled !== false,
    createdAt: at,
    updatedAt: at,
    lastRunAt: null,
    runCount: 0,
  };
}

export function updateAutomation(
  data: AutomationData,
  id: string,
  patch: Partial<Pick<Automation, 'name' | 'prompt' | 'enabled'>>,
  at = Date.now(),
): AutomationData {
  let found = false;
  const automations = data.automations.map((automation) => {
    if (automation.id !== id) return automation;
    found = true;
    const name = patch.name === undefined ? automation.name : text(patch.name).slice(0, MAX_NAME_LENGTH);
    const prompt = patch.prompt === undefined ? automation.prompt : text(patch.prompt).slice(0, MAX_PROMPT_LENGTH);
    if (!name) throw new Error('自动化名称不能为空');
    if (!prompt) throw new Error('自动化提示词不能为空');
    return {
      ...automation,
      name,
      prompt,
      enabled: patch.enabled === undefined ? automation.enabled : patch.enabled !== false,
      updatedAt: at,
    };
  });
  if (!found) throw new Error('自动化不存在');
  return { ...data, automations };
}

export function addAutomation(data: AutomationData, automation: Automation): AutomationData {
  if (data.automations.length >= MAX_AUTOMATIONS) throw new Error(`最多保存 ${MAX_AUTOMATIONS} 条自动化`);
  return { ...data, automations: [...data.automations, automation] };
}

export function deleteAutomation(data: AutomationData, id: string): AutomationData {
  if (!data.automations.some((automation) => automation.id === id)) throw new Error('自动化不存在');
  return {
    ...data,
    automations: data.automations.filter((automation) => automation.id !== id),
    runs: data.runs.filter((run) => run.automationId !== id),
  };
}

export function recordAutomationRun(
  data: AutomationData,
  id: string,
  status: AutomationStatus,
  message: string,
  at = Date.now(),
): AutomationData {
  let found = false;
  const automations = data.automations.map((automation) => {
    if (automation.id !== id) return automation;
    found = true;
    return {
      ...automation,
      lastRunAt: at,
      runCount: automation.runCount + (status === 'sent' ? 1 : 0),
      updatedAt: at,
    };
  });
  if (!found) throw new Error('自动化不存在');
  const run: AutomationRun = {
    id: idOf('run'),
    automationId: id,
    at,
    status,
    message: text(message).slice(0, 200) || (status === 'sent' ? '已发送' : '运行失败'),
  };
  return { ...data, automations, runs: [run, ...data.runs].slice(0, MAX_RUNS) };
}
