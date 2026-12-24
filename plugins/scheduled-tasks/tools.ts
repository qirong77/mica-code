import type { PluginDataApi } from '@packages/mica-plugin/index.js';
import { MicaTool, type ToolInput } from '@packages/mica-tools/index.js';
import { validTimeZone } from './calendar.js';
import { prepareTaskSave, readSnapshot } from './store.js';

export class ScheduledTaskCreateTool extends MicaTool {
  constructor(private readonly data: Pick<PluginDataApi, 'read' | 'write'>) {
    super(
      'scheduled_task_create',
      '创建并启用一条 Mica 定时任务。桌面端运行时，到点在指定目录新开会话执行指令。',
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: '任务名称，最多 64 个字符。' },
          prompt: { type: 'string', description: '新会话可独立执行的指令，最多 8000 个字符。' },
          cwd: { type: 'string', description: '本机已存在的工作目录绝对路径。' },
          timeZone: { type: 'string', description: 'IANA 时区，省略时用本机时区。' },
          schedule: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['once', 'daily', 'weekly', 'monthly'] },
              time: { type: 'string', description: '24 小时制 HH:mm。' },
              date: { type: 'string', description: 'once 必填，YYYY-MM-DD。' },
              weekdays: {
                type: 'array',
                items: { type: 'integer', minimum: 0, maximum: 6 },
                description: 'weekly 必填，0 周日，1 至 6 周一至周六。',
              },
              day: {
                type: 'integer',
                minimum: 1,
                maximum: 31,
                description: 'monthly 必填，每月几号；当月没有这一天时取月末。',
              },
            },
            required: ['kind', 'time'],
          },
        },
        required: ['name', 'prompt', 'cwd', 'schedule'],
      },
      { readOnly: false },
    );
  }

  async execute(input: ToolInput): Promise<string> {
    const { name, prompt, cwd, schedule, timeZone } = input;
    if (input.id != null || input.revision != null) return '只能新建定时任务，不能修改已有任务。';
    if (input.enabled === false) return '未创建任务。此工具仅支持创建并启用定时任务。';
    if (timeZone != null && !validTimeZone(timeZone)) return '创建失败，请填写有效的 IANA 时区。';
    try {
      const { data, version } = readSnapshot(this.data.read());
      const { task, next } = prepareTaskSave(data, { name, prompt, cwd, schedule, timeZone }, Date.now());
      if (task.nextRunAt === null) return '未创建任务。没有可用的下次运行时间。';
      const nextRun = new Date(task.nextRunAt).toLocaleString('zh-CN', { timeZone: task.timeZone, hour12: false });
      const result = this.data.write(next, { expectedVersion: version });
      if (!result.ok) return `定时任务未创建。${result.error}`;
      return `已创建并启用「${task.name}」(${task.id})，下次运行 ${nextRun} (${task.timeZone})。工作目录 ${task.cwd}。`;
    } catch (error) {
      return `创建定时任务失败。${error instanceof Error ? error.message : String(error)}`;
    }
  }

  onToolUseDisplayText(input: ToolInput): string {
    return `创建定时任务 ${String(input.name ?? '')}`;
  }
}
