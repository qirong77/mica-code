import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { PluginDataReadResult } from '@packages/mica-plugin/index.js';
import { runtimeTimeZone, validTimeZone } from './calendar.js';
import { buildTask, MAX_TASKS, parseData, replaceTask, taskAtRevision, type ScheduleData } from './model.js';

export type Snapshot = { data: ScheduleData; version: string | null };

export function readSnapshot({ value, version }: PluginDataReadResult): Snapshot {
  // 只有文件缺失时才初始化空库。已存在但内容损坏时禁止覆盖。
  if (version !== null && value == null) {
    throw new Error('定时任务数据文件已损坏；请修复或备份后删除 plugin-data/scheduled-tasks/data.json');
  }
  return { data: value == null ? { version: 1, tasks: [], runs: [] } : parseData(value), version };
}

function validateCwd(value: unknown): string {
  const cwd = typeof value === 'string' ? value.trim() : '';
  if (!cwd) throw new Error('请选择工作目录');
  if (!isAbsolute(cwd)) throw new Error('工作目录必须是绝对路径');
  let stats;
  try {
    stats = statSync(cwd);
  } catch {
    throw new Error('工作目录不存在，或当前用户无权访问');
  }
  if (!stats.isDirectory()) throw new Error('工作目录不是一个文件夹');
  return cwd;
}

/** 桌面表单和会话工具共用保存规则。调用方用读取时的版本提交，不启动调度器。 */
export function prepareTaskSave(data: ScheduleData, values: Record<string, unknown>, now: number) {
  const timeZone = validTimeZone(values.timeZone) ? values.timeZone : runtimeTimeZone();
  const cwd = validateCwd(values.cwd);
  const previous = typeof values.id === 'string' && values.id ? taskAtRevision(data, values) : undefined;
  if (!previous && data.tasks.length >= MAX_TASKS) throw new Error(`最多保存 ${MAX_TASKS} 条定时任务`);
  const task = buildTask(values, { id: previous?.id ?? `task_${randomUUID()}`, cwd, timeZone, now, previous });
  return { task, next: previous ? replaceTask(data, task) : { ...data, tasks: [...data.tasks, task] } };
}
