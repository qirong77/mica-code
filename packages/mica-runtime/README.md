# mica-runtime

`mica-runtime` 是 Mica Code 的运行时协议与状态基础包。它定义用户输入、运行事件、控制器接口、快照和消息队列等通用运行时原语。

## 主要能力

- 常驻宿主的 `RuntimeTurnBeforeHookEvent.control(policy)` 绑定当前运行的 `TurnPolicy`，返回仅能中断本轮的回调。每轮只允许一个控制者，后续提交继续使用原队列和会话租约。

- `mica/sessionContext/updated` 携带已保存的会话版本、当前上下文占用与最近请求回执。

`mica/capabilities/get` 在原能力目录之外提供 `MicaRuntimeCapabilityInspection`：当前插件装配及贡献、MCP 工具的完整 schema、按来源分段的下一轮提示词预览和最近发送存档。提示词控制通过全局配置 API 持久化，不改写历史存档或轮中请求。

- 定义 runtime controller 接口。
- `SubmitOptions.ifIdle` 要求立即启动，`shouldSubmit` 在提交前核对调用方的条件。宿主分别用 `busy` 和 `changed` 表示拒绝。`input:received` 通过 `event.gate` 把条件交给排队处理器，在实际占用队列前复核。持久 headless 的 `turn:after` 携带本轮 `signal`，收尾期间的等待也能随停止操作取消。
- `RuntimeInput` 可携带 `displayText`，用于让 UI 展示更友好的输入摘要，同时保留完整 `text` 发送给 agent。
- 定义 runtime event 与 event bus。
- 定义 headless 的 Codex exec `ThreadEvent` JSONL（`codexExecEvents.ts`）与 app-server v2 JSONL（`codexProtocol.ts`）事件 schema 与编码辅助。
- `MICA_SESSION_NOTIFICATIONS.noticeUpdated`（`mica/notice/updated`）实时推送已保存的会话 notice（`threadId` / `notice` / `noticeIndex` / `replace`）；`notice.title` 是可选的显示标题，`notice.displayContent` 是可选的短结论，`noticeIndex` 是当前持久化对话内 notice 的零基槽位索引，不写回存储。客户端据此幂等更新同一行，并按 `command` 原位收尾运行中记录，不替换正文历史，也不重放已落盘 notice。
- 定义可用于 UI 同步或会话保存的 view snapshot。
- 提供 `MessageQueueService` 管理运行中输入排队状态。
- 定义插件可用的 owner-aware queue capability，以及 `input:received`、`turn:after`、`session:launch` hook event 类型（`session:launch` 把 CLI 启动参数中的 Thread 交给插件 guard 认领）。

## 使用入口

```ts
import { micaRuntime } from '@packages/mica-runtime/index.js';

const queue = new micaRuntime.MessageQueueService();
queue.enqueue({ text: '继续' });
```

## 设计约束

- 本包只放运行时协议和状态原语，不依赖 Ink UI。
- UI 适配逻辑放在应用层或 `packages/mica-ui`。
- 具体 agent 调用、session 持久化和命令实现由上层组合。

## 目录说明

- `RuntimeController.ts`：运行时控制器接口。
- `RuntimeInput.ts`：用户输入类型。
- `RuntimeEvent.ts`、`RuntimeEventBus.ts`：运行时事件定义与事件总线。
- `RuntimeStatus.ts`：运行状态类型。
- `RuntimeViewSnapshot.ts`：运行时视图快照。
- `SubmitResult.ts`：提交结果。
- `AbortResult.ts`：中止结果。
- `MessageQueueService.ts`：运行中输入排队服务。
- `PluginRuntime.ts`：插件 runtime queue capability、opaque owner 和 hook event 类型。
- `codexExecEvents.ts`：`mica exec --json` 的 Codex exec ThreadEvent JSONL 类型（`thread.started`/`turn.started`/`item.*`/`turn.completed`/`error`，item 类型 `agent_message`/`reasoning`/`command_execution`）、编码与输出。
- `codexProtocol.ts`：Codex v2 App Server 协议子集（`mica app-server` 用）——JSON-RPC 风格 framing（每行一个 JSON、无 `jsonrpc` 字段）、请求/响应/错误/通知编解码、方法名与通知名常量。除 Codex 通知外还有 Mica 增量扩展通知：`MICA_QUEUE_NOTIFICATIONS`（`mica/queue/*` 排队态）、`MICA_TASK_NOTIFICATIONS`（`mica/backgroundTasks/updated`、`mica/subagentTasks/updated` 跨 turn 常驻任务快照，含 `MicaBackgroundTaskItem`/`MicaSubagentTaskItem` 类型）与 `MICA_SESSION_NOTIFICATIONS`（`mica/sessionHistory/replaced`，session\_\* 工具替换持久化历史后的刷新信号）。扩展**请求**在 `MICA_METHODS`，都是纯查询/命令（对 Codex 客户端不可见）：`mica/turn/editMessage`（desktop 双击编辑用户消息——host 按归一化文本定位该用户消息，截断它及其之后的对话与 usage，再用新文本重跑，参数 `MicaEditMessageParams`）、`mica/queue/recall`（按 `clientMessageId` 把 after_iteration 槽里的排队输入取回给客户端，等价于 CLI 的 shift+←；只清槽、不启动 turn，所以 turn 运行中也必须可用，desktop 的撤回按钮/快捷键走它）、`mica/backgroundTasks/kill|output`（终止后台 shell 任务 / 读取它的输出，快照只带运行中的任务，所以 output 响应里另带一份 `MicaBackgroundTaskItem` 投影以保留结束状态与退出码）与 `mica/subagentTasks/detail|kill`（按需读取 subagent 任务的 prompt/时间线/结果/usage，或停止它；`MicaSubagentTaskDetail` 是唯一带 transcript 的形状，刻意不进每秒快照）。
- `index.ts`：公共 API 聚合导出。
