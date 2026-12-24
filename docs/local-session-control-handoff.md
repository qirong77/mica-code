# 本机会话控制通道（方案 A）交接文档

> **历史记录 · 2026-12-22。** 下列文件位置、验证结果与待办仅描述当时的工作。当前协议和附着行为见 [Headless 手册](../agent/headless.md#协议) 与 [Desktop 手册](../agent/desktop.md)，不要把下文的待办当成当前状态。
>
> 目标（用户原话）：本机运行时，mica 派发的 subagent 子会话、或通过命令行启动的新 session，要和「输入框发起的会话」完全一致——各种 UI、状态、用户可操作的内容都一致。
>
> 用户选择的方案：**A 本机控制通道（完全一致）**。另有一条附带需求：派发子代理时能直接指定名称（`subagent_drive` 的 `title` 要作为会话标题，并写清楚、接管时也生效）。

## 设计一句话

正在跑轮的 `mica app-server` 在 `$MICA_HOME/live/hosts/` 下发布一条私有 Unix socket，说的就是 app-server 自己的 Codex v2 JSONL 协议；桌面运行时连上去以后，把这条会话当成自己的一条普通 run 来驱动。实时事件、排队、停止、回答提问、插件面板、会话菜单全部复用现有协议与 `host/chat.js` 链路，不造第二套接口。

- **通道只在轮次进行中存在**：谁持有 turn lease 谁发布；轮次结束（executor `onIdle`）就收起 socket，会话回归空闲。桌面下一次发送照常起自己的宿主。
- **附着握手**：新方法 `mica/host/attach`（`packages/mica-runtime/codexProtocol.ts` 的 `MICA_METHODS.attachHost`）返回线程快照 + `running` / `turnId` / `prompt` / `startedAt` + `replay`（当前这一轮从开始到现在的通知重放，增量合并，末尾附最新整值快照与队列）。
- **多客户端**：`mica app-server` 的 stdio 仍是主客户端（只有它的 `shutdown` 结束进程）；控制连接是同一会话的附加客户端：通知广播给所有连接，请求响应只回给发起连接；socket 断开不影响轮次。
- **桌面侧**：`apps/desktop/src/host/chat.js` 给附着连接包一个「像子进程」的传输对象，run 的既有逻辑不变；`handleHostNotification(..., { replay: true })` 只把状态与 `run.events` 填成「如果桌面从头就在」的样子，不推实时帧、不通知侧栏、不发退出事件。随后 `chat:restore` / `chat:is-running` 把这份状态交给页面，页面行为与输入框发起的会话一致（发送、排队、停止、回答提问、插件面板都走原 IPC）。
- **外部宿主生命周期归它自己的主人**：`terminateHostRun` / `disposeAllChatRuns` 对 `run.external` 只断开桌面连接，不发 shutdown、不 kill 对方进程。

## Socket 布局（`packages/mica-session/localHostControl.ts`）

`$MICA_HOME/live/hosts/`（0700，当前用户私有；Windows 返回 null 不发布）：

- `<key>.json`：指针文件 `{ version: 1, socket: '<key>-<nonce>', pid, updatedAt }`，原子 rename 写入
- `<key>-<nonce>`：真正监听的 Unix socket；`<key>` = sha256([sessionService url, machineName, sessionId]) 前 8 个 hex，`<nonce>` = 2 字节随机 hex
- 指针里的 socket 名必须匹配单段文件名（只允许本 key 前缀），防止路径穿越
- `key`/文件名偏短是因为 Unix socket `sun_path` 上限 104 字节，测试的临时 MICA_HOME 路径很长
- 关闭时不主动 unlink 指针/socket 以外的任何东西：libuv 关 pipe server 会 unlink 它自己 bind 的路径，所以每个发布用随机文件名 + 指针切换，避免旧宿主关掉新宿主的 socket；关闭时只在指针仍指向自己时删指针
- 导出：`serveLocalHostControl` / `connectLocalHostControl` / `localHostControlPath`（`packages/mica-session/index.ts` 已导出）

## 已完成（代码）

### 1. `packages/mica-session/localHostControl.ts`（新）+ `.test.ts`（新）
服务端/客户端/路径解析与权限校验；单测 **4 项通过**（`node node_modules/vitest/vitest.mjs run --project unit packages/mica-session/localHostControl.test.ts`）。

### 2. `packages/mica-runtime/codexProtocol.ts`
- `MICA_METHODS.attachHost = 'mica/host/attach'`
- 类型 `MicaHostAttachReplayEntry`、`MicaHostAttachSnapshot`

### 3. `apps/cli/src/cli/runAppServer.ts`
- `writeNotification`：带 `emittedAtMs` 编码一次，写 stdout 并广播给所有 `controlPeers`；同时写入 **turn journal**
- **turn journal**：`recordTurnJournal` 记录当前轮次通知（相邻 `item/agentMessage/delta`、`item/reasoning/textDelta`、`item/commandExecution/outputDelta` 按同目标合并；整值快照类方法存最新进 `stateNotifications`：`mica/backgroundTasks/updated`、`mica/subagentTasks/updated`、`mica/waitTasks/updated`、`mica/ask/updated`、`mica/host/maintenance`、`mica/queue/changed`、`mica/sessionContext/updated`、`mica/capabilities/updated`、`mica/sessionState/updated`、`mica/pluginSettings/updated`）；`currentTurnReplay()` 返回 journal + 最新快照 + 由 `executor.pendingInputs` 生成的 `mica/queue/changed`；上限 4000 条 / 16MB，超出记 `journalTruncated`
- **控制通道生命周期**：`onEvent` 的 `turn:start` → 设 `activeTurnPrompt = displayInputText(event.input)` 并 `ensureControlHost()`；`onIdle` → `closeControlHost()`；`cleanup` 也关
- **请求循环重构**：原 `for await (const line of rl)` 循环体抽成 `handleIncomingLine(client, line)`；stdio 主客户端为 `primaryClient`；每个请求的 `writeResponse` / `writeError` 绑定发起连接的 `client.send`；解析错误回给发起连接；只有 primary 的 `shutdown` 设置 `primaryShutdownRequested`
- **`mica/host/attach` handler**：返回 `threadResponse(ctx)` + `sessionId` + `running: ctx.executor.isBusy` + `turnId` + `prompt/startedAt/replay`（来自 `ctx.attachSnapshot`）
- `HostContext` 新增 `attachSnapshot?: () => { prompt, startedAt, replay, truncated? }`

### 4. `apps/desktop/src/host/chat.js`
- 引入 `connectLocalHostControl`、`MICA_METHODS`
- 抽出 `handleChatHostError` / `handleChatHostClose`（spawn 宿主与附着宿主共用；external 的错误不记 `host.spawn-failed`；close 的失败文案区分「本机会话宿主的连接中断了…」）
- 新增附着区：`createAttachedChild(connection)`（伪子进程：stdin.write → connection.send，stdin.writable、on/once、stderr、kill() 空实现、close() 断开、finish() emit close、pid: null）、`createAttachedRun`、`detachAttachedRun`、`seedAttachedRun`（先填 sessionId/prompt/startedAt/turnId，再把 `snapshot.replay` 逐条走 `handleHostNotification(..., { replay: true })`）、`attachLocalHostRun`（连接 → 替换 idle 桌面宿主 → 建 run → `mica/host/attach` 握手 → running !== true 则静默 detach 返回 null）、`maybeAttachLocalHost`
- `handleHostNotification(id, run, notification, { replay })`：replay 模式跳过 postNotify / pushRunStarted / sender.send / sendChatExit / pushQueueState / replayMaintenanceQueue / notifySessionListChanged / readSessionById 重载等副作用；`pushChatEvent(run, event, replay)` replay 时只 `appendBufferedEvent` 不 pace；`mica/notice/updated` replay 时进 `run.events`；`mica/sessionHistory/replaced` replay 跳过
- 接入点：
  - `chat:restore`：读取状态前 `await maybeAttachLocalHost(id, event.sender, sessionId)`（`!following` 时）
  - `startRun`：`existing` 改为 `let`；external 且 !running 时先 `disposeHost`；无 existing 时 `maybeAttachLocalHost` 后再走原 `existing?.child` 分支（附着的 run 走普通 busy/steer/queue 逻辑）
  - `ensureResidentRun`：有 sessionId 且无本地 running 宿主时先 `attachLocalHostRun(..., { force: true })`，成功直接返回 `{ run }`（面板/能力/菜单/改名都走附着）
  - `terminateHostRun`：`run.external` 只 `run.child.close()`（断开连接）后 return
  - `disposeAllChatRuns`：额外关闭所有 external run 的连接
  - `chat:rename-session`：`liveRun` 分支不再限本地模式（cloud 附着也能改）；本地 `hasLiveTurnLease(target)` 时用临时 `attachId = 'rename:' + target` 附着 → 发 `mica/session/rename` → `disposeHost(attachId)`；连不上才返回原来的「另一个终端或窗口里运行」错误

### 5. 渲染层：解除 subagent 派生会话的只读
- `apps/desktop/src/renderer/src/composer-readonly.js`：去掉 `nestedSession` 只读（只剩外机会话）；`.test.js` 已更新
- `apps/desktop/src/renderer/src/ChatView.jsx`：移除 `parentSessionId`/`forkedFromSessionId` props 及 `nestedSession` 相关判断（readonlyReason、拖入文本拦截、remoteRunning 状态行文案）；只读跟随（无控制通道的宿主，如 TUI）仍保留通用「只读」文案
- `apps/desktop/src/renderer/src/App.jsx`：移除给 ChatView 传的 parentSessionId/forkedFromSessionId，更新注释
- 侧栏 subagent 徽标、固定父子嵌套、不可拖拽等仍保留（未改）

### 6. subagent 名称 & 宿主身份
- `plugins/subagent/subagentProcess.ts`：不再 `delete env.MICA_PLUGIN_DESKTOP_HOST`，子会话继承父会话的桌面宿主标记（父在桌面宿主 → 子会话也有 ask/面板/会话菜单等桌面能力面，可被桌面附着；父在 TUI/exec → 仍 headless）
- `plugins/subagent/subagentProcess.test.ts`：期望改为 `desktopHost: 'test-desktop-host'`
- `plugins/subagent/tools.ts`：`title` 描述改为「子会话名称（侧栏/会话列表标题）…新建议必填提示，接管时给了就改名」；spawn 结果文案更新（不再说「要等这一轮结束才持久化」）
- `plugins/subagent/registry.ts`：`attach` 里给了 `title` 时调用 `process_.rename(entry.title)`（失败只 warn）
- `plugins/subagent/index.ts`：`DELEGATION_PROMPT` 的 `<how>` 增加「用 `title` 给它起短名字」

### 验证现状
- `bunx tsc --noEmit`：通过（最近一次）
- 已跑通过：`plugins/subagent` 全部 227 项、`apps/cli/src/cli/runAppServer.test.ts`、`composer-readonly.test.js`、`packages/mica-session/localHostControl.test.ts`
- **未跑**：desktop host 测试（`apps/desktop/src/host/*.test.js` 通过 `apps/desktop/scripts/run-tests.mjs` 跑）、真实桌面端到端、cloud 模式附着

## 下一步 / 待办（按优先级）

1. **写 app-server 附着的流程测试**（新 `apps/cli/src/cli/localHostControl.flows.test.ts`，参考 `pluginPanel.flows.test.ts` 的 mock provider + 真实 `bun apps/cli/src/index.ts app-server` 子进程）：
   - 起一轮（mock provider 延迟结束），等 `turn/started` 拿到 sessionId / turnId / threadId
   - `connectLocalHostControl(sessionId)` → 发 `mica/host/attach` → 断言 `running: true`、`turnId`、`prompt`、`replay` 里有 `turn/started` 与合并后的 `item/agentMessage/delta` 前缀
   - 从 socket 发 `turn/interrupt` 或 `turn/steer`，断言 stdio 侧也收到广播通知、`turn/completed` 正常
   - 轮次结束 + executor idle 后，`localHostControlPath(sessionId)` 为 null、新连接返回 null
2. **桌面 host 侧单测 / 手工验证**：
   - 运行 `apps/desktop` 的测试（看 `apps/desktop/scripts/run-tests.mjs` 怎么跑 `src/host/*.test.js`）；考虑为 `attachLocalHostRun`/`seedAttachedRun`/replay 分支补最小单测（可以把连接层 mock 成 fake connection 或直接起一个真实 localHostControl server 发 attach 响应）
   - 用隔离数据目录 + 隔离端口起真实桌面 preview（按 `agent/build.md`）：开一条 CLI 启动的 `mica app-server --dir ...` 跑一轮（可用脚本走 stdio `turn/start`），在桌面里打开该会话，确认：实时正文/思考/工具、状态行、停止按钮、发送排队/steer、回答提问、插件面板、结束后 socket 收起、下一句由桌面宿主续跑
   - 验证「会话已打开、外部后来才开始跑」路径：`leaseActive` effect → `chatResyncRef.request()` → `chat:restore` → attach；以及 derived（subagent）`externalRunning` effect → restore → attach（注意该 effect 先置 `remoteRunningRef=true`，restore 时若 `state.running` 为真会改回 false）
3. **TUI / `mica exec` 尚未接入控制通道**（方案 A 只覆盖了 `mica app-server` 宿主）：
   - `mica` 交互 TUI（`LocalRuntimeController`）与一次性 `mica exec` 仍走原来的只读跟随（`chat-follow`）+ 空闲后桌面接管
   - 若要做到「任意本机会话宿主」，需要给 TUI 写一个本地控制适配器（`LocalRuntimeController` 的 submit/abort/queue + `MicaUiRuntimeBridge` 事件投影为 Codex 通知 + 插件面转发），或明确在 UI/文档里说明这两类宿主为降级模式
4. **核对几个边缘语义**：
   - `chat:is-running` 没有触发 attach（避免 share cookie 场景走 attach；`/api/invoke` 对 share 限制的检查在 `apps/desktop/src/server/index.js` 约 553 行）。确认 share 页不会误触附着；`chat:restore` 只有 full access 会走
   - `attachLocalHostRun` 里 `hostTaskRequest` 超时 5s；`disposeHost(id)` 对 idle 桌面宿主的替换；attach 失败时 `detachAttachedRun` 与 close 处理是否重复 settle（已用 `terminated`/`runs` 判等，需测试）
   - cloud 模式：socket key 含 `sessionServiceConnection`，理论可在 cloud 模式附着同机宿主，但 `cloudHandshake` / `withCloudWorkspace` / `readChatState` 的 `remoteRunning` 在 cloud 下恒 false，需实测确认 `chat:restore` 的 `state.running` 能正确走通、且 `startRun` 不会去 `spawnChatHost` 重复起宿主
   - `handleHostNotification` replay 模式下 `run.startedAt` / `run.prompt` 与存档用户消息对齐（`historyBeforeRunReplay` 靠 `state.prompt` 裁掉重复行）；`mica/turn/input` 的 replay 顺序（`mica/turn/input` 先于 `turn/started`）要在测试里覆盖
   - `readChatState` 的 `remoteRunning` 对 attached run：附着 run 运行中 `run.running=true` 时不会是 remoteRunning；但在轮间 `run.running` 瞬间 false 时 `hasLiveTurnLease(sessionId, liveRunForSession(sessionId)?.child?.pid)` 的 `child.pid` 为 null，可能短暂变 true（lease 在 turn:finish 已释放，通常不会）。留意测试
5. **文档同步**（改了架构/协议/用户可见行为，按 `AGENTS.md` 必须与代码同次更新，目前还没改）：
   - `agent/desktop.md`：193/280/290 行附近「派生会话只读」「subagent 只读」已过时；补本机控制通道 / attach / external run 说明；`chat-follow` 只读跟随现在只是无控制通道时的降级
   - `agent/headless.md`：`mica/host/attach` 方法、`mica app-server` 的控制通道与多客户端语义、turn journal/replay
   - `agent/storage.md`：`live/hosts` 控制通道（与 `cloudLiveTurn` / `localPresence` 并列）
   - `agent/agents.md` / `plugins/README.md` / `plugins/subagent/README.md`：子会话继承桌面宿主标记（不再「纯 headless 宿主」）、`title` 是会话名且 attach 时也改名
   - `packages/mica-session/README.md`：新导出与 `localHostControl`
   - `packages/mica-runtime/` 相关 README 若有协议方法清单也要补
6. **可选打磨**：
   - `chat.set-cwd` / `editRunMessage` 在外部运行时的提示文案（现在仍可能报「另一个窗口或终端运行」/「Mica 正在运行」）
   - `runSnapshots` / `ask` 在 replay 中已通过 state 通知与 `chat:is-running` 回传，可确认 `chat:is-running` 返回的 `ask`/`queuedItems` 对 attached run 正常
   - `subagent_drive` 是否要支持 `name` 别名（目前只有 `title`；LLM 若填 `name` 会被忽略——可考虑在 schema 加 `name` 或 execute 里兜底）

## 工作区提醒

本轮开始时工作区已有别的会话的未提交改动（README、agent/desktop.md、plugin-host.js、session-annotations.*、app.css、chat-mobile.css、QuickPickDialog、SessionTree、session-menu-plugins、session-tags 插件删除等）。**不要回滚/覆盖那些文件里不属于本任务的改动**；本次改动涉及的文件：

- `packages/mica-session/localHostControl.ts`（新）、`localHostControl.test.ts`（新）、`packages/mica-session/index.ts`
- `packages/mica-runtime/codexProtocol.ts`
- `apps/cli/src/cli/runAppServer.ts`
- `apps/desktop/src/host/chat.js`
- `apps/desktop/src/renderer/src/composer-readonly.js`、`composer-readonly.test.js`、`ChatView.jsx`、`App.jsx`
- `plugins/subagent/subagentProcess.ts`、`subagentProcess.test.ts`、`tools.ts`、`registry.ts`、`index.ts`

## 2026-12-22 续作更新

- **本机附着流程测试**（`apps/cli/src/cli/localHostControl.flows.test.ts`，3 项通过）：
  - attach 重放当前轮 + steer 排队 + 排队的输入自动进入下一轮 + 轮次结束 socket 收起；
  - 控制连接 `turn/steer` 校验 `threadId`（不匹配拒绝），`turn/interrupt` 校验 `turnId` 后真正中止，`turn/completed(interrupted)` 广播到 stdio 与控制连接；
  - `mica app-server --title/--thread/--tag` 在 `thread/start`（含 `parentSessionId` 换会话 id 的路径）落盘并注入首轮提示词。
  - 测试隔离要点：控制 socket 的 key 依赖 `MICA_HOME` 与存储目标，父测试进程需临时切换到同一隔离 home；Unix socket 路径上限 104 字节，macOS 的 `os.tmpdir()` 太长，测试 home 用 `/tmp/mlc-*`；停用 `session-rename` 避免首轮前多一次模型请求干扰 mock provider。
- **控制通道补齐**：`turn/steer` 增加 `threadId` 校验（空值兼容旧客户端，与 `turn/interrupt` 同口径）；修复 `HostContext.sessionId` 是请求开始时快照的问题（改 getter，`thread/start` 切换会话后响应与后续校验使用新 id）。
- **CLI 启动元数据**：`mica exec` / `mica app-server` 支持 `--title`、`--thread`、`--tag`（可重复，缺失标签自动新建）；标题与 Thread 绑定经 `writeCurrentAsync` 落盘（云端先租约+刷新再写，避免被 turn 的 refresh 覆盖）；Thread 由插件 `session:launch` guard 认领；`--tag` 写内置标签文档（云端 `app_settings.session-tags` CAS + 合并），`--no-save` 与它们互斥。标签编解码/合并提取到 `packages/mica-plugin/sessionTags.ts`，桌面同步与 CLI 共用。`mica exec` 两段新增流程测试通过。
