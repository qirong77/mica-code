// One session carrying every persisted transcript form, in a single page.
// Provider/model match the seeded preview config (seed-config.mjs)
// so a live mock turn can continue the same session.
// Run: MICA_HOME=$PWD/temp/ui-forms-home bun apps/desktop/scripts/ui-forms/seed-session.ts
import { join } from 'node:path'
import { SessionStore } from '../../../../packages/mica-session/sessionStore.ts'

const home = process.env.MICA_HOME || join(process.cwd(), 'temp/ui-forms-home')
const store = new SessionStore(join(home, 'session.sqlite3'))
const NOW = Date.now()
const H = 3_600_000, M = 60_000
const t0 = NOW - 8 * H
type Row = Record<string, unknown>
const user = (text: string, at: number, extra: Row = {}): Row => ({ role: 'user', content: text, sentAt: at, ...extra })
const assistant = (text: string, at: number, extra: Row = {}): Row => ({ role: 'assistant', content: text, finishedAt: at, ...extra })
const notice = (text: string, extra: Row = {}): Row => ({ role: 'notice', content: text, ...extra })
const piUser = (text: string, ts: number) => ({ role: 'user', content: text, timestamp: ts })
const piAssistant = (text: string, ts: number) => ({
  role: 'assistant', content: [{ type: 'text', text }], api: 'openai-responses', provider: 'preview',
  model: 'mock-chat',
  usage: { input: 1200, output: 300, cacheRead: 900, cacheWrite: 0, totalTokens: 1500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: 'stop', timestamp: ts,
})

const boundary = `[Mica compact boundary]\n${JSON.stringify({ createdAt: new Date(t0 + 2 * H).toISOString(), beforeTokenEstimate: 1190000, keptTokenEstimate: 131700, summarizedCount: 42, keptCount: 9 })}`
const checkpoint = `[Mica compact checkpoint]\n\nThis session is being continued from a previous conversation. The summary below covers the earlier portion of the conversation.\n\n## 目标\n排查登录 token 刷新失败后界面状态不一致。\n\n## 进展\n- 已定位入口\n- 已确认重试上限 3 次\n\n## 下一步\n把重试做成可配置，并补回归用例。`

const rows: Row[] = [
  // 基础对话：多段、脚注、markdown、引用
  user('帮我看一下登录链路，重点是 token 刷新那一段。顺便用 [skill:browser-control](/home/mock/.mica/plugin-skills/browser-control/SKILL.md) 的方法核对一次。', t0),
  assistant('我先把登录入口和刷新逻辑通读一遍，结论在最后。\n\n## 入口\n\n入口在 `apps/desktop/src/host/chat.js`，刷新走的是 `refreshAccessToken`。\n\n- 先判断 token 是否过期\n- 过期才重新签发\n- 并发请求共用同一次刷新', t0 + 42_000),
  assistant('还有一个细节：刷新失败时不会清空已加载的历史，只是状态行报「同步会话」失败。', t0 + 48_000),
  user('那刷新失败重试几次？', t0 + 3 * M),
  assistant('最多重试 **3 次**，间隔 1s / 3s / 10s。\n\n| 次数 | 等待 | 说明 |\n| --- | --- | --- |\n| 1 | 1s | 立即重试 |\n| 2 | 3s | 短退避 |\n| 3 | 10s | 最后一次 |', t0 + 3 * M + 18_000),
  user('这是一条系统事件，不是用户发言。演示用系统事件行：渲染成通知，而不是用户气泡。', t0 + 8 * M),
  // 长回复摘要 DigestNotice 三态
  user('把这份很长的排查报告总结一下。', t0 + H),
  assistant('报告看完了，要点如下（完整版在下面的摘要卡里）。', t0 + H + 9_000),
  notice('根因在缓存失效：写入后没有失效读缓存，导致旧投影被复用。修复是写入成功后统一失效，并在读路径加版本校验。影响范围仅限云端会话列表，不影响本地 SQLite。', {
    displayContent: '根因在缓存失效：写入后没有失效读缓存，导致旧投影被复用。修复是写入成功后统一失效，并在读路径加版本校验。影响范围仅限云端会话列表，不影响本地 SQLite。',
    content: '根因在缓存失效：写入后没有失效读缓存，导致旧投影被复用。修复方案分三步：\n\n1. 写入成功后统一失效读缓存；\n2. 读路径带版本校验，版本不符直接回源；\n3. 补一条「写后立刻读」的回归用例。\n\n影响范围仅限云端会话列表（`GET /v1/sessions`），不影响本地 SQLite。回滚方式是关掉失效开关，旧行为立刻恢复。',
    variant: 'digest', command: 'digest:1', status: 'info',
  }),
  notice('正在提炼回复要点…', { variant: 'digest', command: 'digest:2', status: 'running' }),
  notice('摘要生成失败：模型返回为空。', { variant: 'digest', command: 'digest:3', status: 'warning' }),
  // A plugin's explicit, user-facing receipt. Internal subagent wake prompts are not notices.
  notice('检查了刷新入口、并发请求和失败重试。\n三个场景均通过，未修改工作区文件。', {
    title: '子代理核对', command: 'review:auth:1', status: 'success',
    displayContent: '登录链路的 3 个场景均已通过。',
  }),
  // 压缩：检查点 + 折叠说明 + 命令回执
  user('继续排查登录问题。', t0 + 2 * H),
  user(boundary, t0 + 2 * H + M),
  user(checkpoint, t0 + 2 * H + M + 1),
  assistant('[tool calls cleared during compact: read_file(apps/desktop/src/host/chat.js), run_shell(git log --oneline -5)]', t0 + 2 * H + 2 * M),
  assistant('[tool calls cleared during compact: grep_search(refreshAccessToken), read_file(packages/mica-session/sessionStore.ts)]', t0 + 2 * H + 2 * M + 500),
  assistant('压缩后接着查：重试上限是 3 次。\n\n[tool calls cleared during compact: run_shell(bun run test)]', t0 + 2 * H + 3 * M),
  notice('上下文压缩已完成\n1.19M → 131.7K · 保留最近 9 条 · 42 条已摘要\n结论：目标与进度已保留，工具结果已清空，可继续排查。\n更早的逐轮正文已不在历史中；如需原文请看会话详情里的压缩记录。', { variant: 'compact', command: '/compact', status: 'success' }),
  notice('正在压缩上下文…已摘要 3/12 轮', { variant: 'compact', command: '/compact-checkpoint', status: 'running' }),
  // 通知全家 + 重试三态
  user('通知形态都摆出来。', t0 + 3 * H),
  notice('已同步会话到云端 · 42 条', { variant: 'info', status: 'success' }),
  notice('提示：当前模型 `mock-chat` 没有声明推理档位，档位选择器将置灰。', { variant: 'info', status: 'info' }),
  notice('警告：上下文已用 92%，建议尽快压缩。', { variant: 'warning', status: 'warning' }),
  notice('出错了：读取会话历史超时（12s）。已加载的部分保留在屏幕上，可手动重试。', { variant: 'error', status: 'error' }),
  notice('正在保存结果…终态 checkpoint 与租约释放中', { variant: 'running', status: 'running' }),
  notice('请求暂时失败，正在重试\n502 Bad Gateway（第 1/3 次）· 上次失败原因：连接被重置', { command: '/retry', status: 'warning' }),
  notice('请求已恢复\n重试第 2 次成功，用时 3.1s', { command: '/retry', status: 'success' }),
  notice('请求失败，已重试 3 次仍不可用\n503 Service Unavailable：服务正在重启，请稍后再试。', { command: '/retry', status: 'error' }),
  assistant('历史区到此为止。接下来这一轮是现场跑的：思考、计划、后台任务、等待、子代理、排队与提问卡会依次出现。', t0 + 3 * H + 4 * M),
]

const timing = (start: number, ms: number) => ({
  startedAt: start, endedAt: start + ms, outcome: 'completed',
  segments: [
    { kind: 'model', start: start + 400, end: start + 400 + ms * 0.6 },
    { kind: 'tool', start: start + 400 + ms * 0.6, end: start + ms - 900, tool: 'run_shell', displayText: 'run_shell', status: 'completed' },
    { kind: 'model', start: start + ms - 900, end: start + ms, tail: true },
  ],
})
const usage = (at: number) => ({ usageId: `u-${at}`, occurredAt: at, inputTokens: 79_500, outputTokens: 2_431, totalTokens: 81_931, cachedInputTokens: 74_200 })

const session = {
  version: 1,
  id: '20261223T130000Z-uiall1',
  title: '[单页演示] 主对话区全部 UI 形态',
  titleSource: 'manual',
  createdAt: new Date(t0).toISOString(),
  updatedAt: new Date(NOW - 3 * M).toISOString(),
  cwd: join(home, 'workspace'),
  turnState: 'completed',
  snapshot: {
    providerId: 'preview',
    protocol: 'openai_responses',
    model: 'mock-chat',
    effort: 'medium',
    role: 'default',
    messageFormat: 'pi-ai-v1',
    messages: rows.flatMap((r) => {
      const text = String((r.displayContent as string) ?? r.content ?? '')
      if (r.role === 'user') return [piUser(text, Number(r.sentAt ?? t0))]
      if (r.role === 'assistant') return [piAssistant(text, Number(r.finishedAt ?? t0))]
      return []
    }),
    conversationMessages: rows,
    usageHistory: [usage(NOW - 8 * M)],
    lastUsage: usage(NOW - 3 * M),
    contextWindowSize: 200_000,
    turnTimings: [timing(t0, 42_000), timing(t0 + 3 * M, 58_000), timing(t0 + 3 * H + 4 * M, 12_000)],
  },
}
store.save(session as never)
console.log('saved', session.id, 'cwd', session.cwd)
