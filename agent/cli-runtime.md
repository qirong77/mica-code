# CLI 运行链路

## 启动

1. `apps/cli/src/app/configWebWorker.ts` 优先分派 Config Web worker。
2. `apps/cli/src/index.ts` 在加载 config/runtime 前分派 version、models、exec、compact、插件命令（`mica commit`）与交互模式；`startup/validate-config.js` 补齐默认值。
3. `Application.start()`：Ink → 配置校验 → 必要时选初始模型 → runtime、session、registry、hooks、services、agent/session manager、UI bridge、subagent manager。
4. 设 active context → 注册内置插件 → 用户插件 `setupAll` 并写 `plugin-status.json` → 启动 UI bridge 与 runtime。
5. 失败时显示修复提示、清理资源、设置 `process.exitCode = 1`。

- `apps/cli/src/app/activeContext.ts` 是应用上下文的唯一全局入口；底层不 import `Application.ts` 取状态。
- 多 agent 命令使用 `createActiveAgentProxy` / `createActiveSessionControllerProxy`。
- 插件 `ctx.onDispose()` 登记的资源在正常卸载与启动失败时都按注册逆序释放；单项清理失败仍继续释放其余资源，正常卸载结束后汇总抛错。`actions.register`、`desktop.panel`、`sessionMenu.register` 与旧的 `desktop.sessionMenu` 的登记由 manager 自动回收，新增 capability 同步登记 disposer。
- provider/model/effort/role 切换先 busy guard，完成后 `reloadConfig(false)`、保存 session、同步 UI。
- 所有协议共享 pi-ai 消息历史；跨协议切换保留历史，由 pi 按目标模型转换工具 ID、图片与思考签名。运行时不保留旧原生历史格式分支。
- `/resume` 与 `--resume` 切到会话自己的 `cwd`（目录缺失时保留当前目录并提示）；app-server 的 resume 以客户端传入的 cwd 为准。
- `mica exec` 支持 `--title <标题>`、`--thread <名字或 id>`、`--tag <名称或 id>`（`--tag` 可重复，缺失的标签自动新建）。插件宿主 `runtime:start` 之后应用启动元数据：Thread 经 `session:launch` guard 由插件认领并绑定，标题用 `renameCurrent(..., { source: 'manual' })`，两者经 `writeCurrentAsync` 落盘后再写标签，最后才启动首个 turn；`--no-save` 与这些参数互斥。手动标题不会被 `session-rename` 插件覆盖。

## Turn 与队列

- TUI 与 headless 在 `turn:before` 通过 `turnControl` 暴露本轮唯一的 `control(policy)`。回调绑定 owner 和运行标识，禁止旧回调中断下一轮。`AgentRuntime.run` 透传 `policy`。只有绑定的轮次缓存候选正文，收到 `continue` 走同一 lease 下的迭代检查点，已执行的工具不重放，答复和临时指引不入历史。真实出队后立即保留用户输入，只有 UI 与命令输入会触发 `steer`。中止验收时保留已结算的候选请求用量。

- `LocalRuntimeController.submit()` 先 trim 并解析命令，再经 `input:received` guard hook 处理普通输入；未被处理的输入进入 turn。
- 每个写 session 的 turn 必须通过 `SessionController.acquireTurnLease()` 取得并登记 turn lease，在 `refreshFromStore()` 之前获取；拿不到就拒绝。lease 必须在 `turn:after` 前释放，finally 保留幂等兜底。空闲辅助用量写回的租约与增量规则见 `storage.md`。轮次之外的维护写入（`HeadlessTurnExecutor.runIdleMaintenance`、`SessionController.writeCurrentAsync`、子代理 usage 记账）走 `acquireRuntimeLease(…, { quiet: true })`：云端租约带 `idle: true` 记成安静租约（不进 running 投影、不点亮侧栏灯），本地模式仍是同一条 turn lease。
- 保存顺序：`running` → 每次工具迭代 checkpoint → 成功 assistant + `completed`；失败/中止存 `error` / `aborted`。非 completed 会话在 `/resume` 标 `（uncompleted）`。
- TUI 正文在屏幕上连续增长。迭代已保存的回复片段保留到下一次正式归档，期间即使插件另存 notice 也不丢失该片段；成功收尾不重复追加。外部只读观察使用同一保存边界和暂存的流式尾部（见 `storage.md`）。
- turn 启动即保存本轮用户输入；headless 对**非 `system`** 的输入都写入（插件 `ctx.runtime.submit` 的一轮在客户端没有乐观气泡，不写就只剩回答），内容取 `displayText`，缺省用真正发给模型的输入。本轮跑完后原文进了 provider 历史，保存时用展示文本**就地替换**那一条（`mergeInFlightUserMessage`），不追加第二条；定位那条消息要按共享归一化（`comparableText`，纯媒体退回图片引用）比，不能按原文——compact 会把图片块换成 `[image omitted during compact]`，原文比对必然落空，那条副本就留在会话末尾（重开 APP 时表现为同一条用户消息渲染两遍）。
- `MessageQueueService` 的每个操作都带 owner；pending input 只放 `pendingInputs`，不提前追加对话或 provider history。
- TUI 与 desktop 的 Enter / Tab / Shift+Tab 统一 `after_iteration`；`after_turn` 只用于插件显式排队、必须等当前 turn 完全结束才送达的输入。
- `after_iteration` 在排队后的第一个完整工具迭代边界消费，不额外等待一轮；provider 先追加本批全部工具结果，再把输入作为 user 消息追加到末尾，保持已有 prompt cache 前缀。冻结撤回期间不消费，释放后等下一个边界；system 输入仍优先。
- 当 `after_iteration` 用户输入被接受、且当前迭代有 `wait_for` 或 `subagent_wait` 在等待时，runtime 只结束该等待工具并返回明确的模型可见结果：`wait_for` 是「用户输入已排队……等待中的任务未取消」，`subagent_wait` 是「用户插入了一条消息，本次等待提前返回」并附各条状态、让模型处理完再重新调用一次。后台 shell / script 进程与子会话都不被中止，输入仍在正常队列中按边界消费。`subagent_wait` 让位前先做一次条件判定：结果已经成立就把真结果交出去，而不是拿占位把已完成的结论推后。真正的 turn abort 仍会中止整轮。
- 新增纯等待工具（只等外部条件、不拥有子进程、不产生副作用）时按同一契约让位：订阅 `ToolExecuteCallbacks.onAfterIterationInputQueued`，命中后返回「用户插入了一条消息」的占位结果，并说明结果怎么重新获取（`wait_id` 续等 / 重新调用）；工具自己绝不取消被等的任务。`wait_for` 的 command/http/port 探测在让位时只取消本次探测，不影响被观察的外部进程或服务。
- 桌面端在明确存在活跃 `wait_for` / 后台任务时也走普通 `after_iteration` 单槽：纯等待工具收到排队输入后先返回占位结果，模型在稳定的迭代边界看到用户消息；不取消被观察的后台任务，不另起轮次，不触发额外压缩，也不会丢掉已保存的思考 checkpoint。
- 当前 turn 没有后续迭代时由 message-queue 的 `turn:after` 兜底；仅 `completed` 自动发送，失败/中止保留输入供撤回。
- 两端都支持 Shift+← 撤回；desktop 的 host 槽走 `mica/queue/recall`。
- `submit` 带两个可选准入条件（`SubmitOptions.ifIdle` / `shouldSubmit`），给「生成完才发」的自动消息用（自动压缩交接、子代理唤醒）：它们在决定要发到真正发出去之间，用户可能已经自己发了一轮、压缩刚占过会话。`ifIdle` 只接受真正空闲（没有轮次、独占任务、排队输入），**绝不排队**——需要排队的场合回 `busy`；`shouldSubmit` 是同步的最后一刻检查，回 false 时整轮放弃、回 `changed`，输入既不写进会话也不进队列；它自己抛错按「不发」处理。
- 检查点分三层，缺一层就会漏掉一种竞争：**入口**（`LocalRuntimeController.submitInputToAgent` / `HeadlessTurnExecutor.startTurn`，在 `input:received` 之前，`ifIdle` 也在这里先拒一次）、**真正入队的那一方**（gate 以 `gate` 字段随 `RuntimeInputReceivedHookEvent` 交给 guard：message-queue 在同步 `enqueue` 之前问 `shouldSubmit`——中间没有 await，问到的结论就是入队时的结论——并对 `ifIdle` 的提交一律不入队，忙就回 `block: busy`）、**写入前**（TUI 在 guard 之后再做一次 `ifIdle` 复检，并在拿到 lease + `refreshFromStore()` 之后问最后一次；headless 在 guard 之后复检 `ifIdle`，带 `shouldSubmit` 的提交则在播报 `turn:start` 之前取 lease、刷新会话、再问一次，首轮因此不在 `runTurn` 里重复刷新）。
- 宿主必须按 block 的 reason 分开：`changed` → `SubmitResult.reason: 'changed'`（提交方自己放弃，别让调用方回去排队重试），其余（`busy` / `queue_full`）→ `busy`（headless 的 `start` 回 `rejected`）。没有 gate 的普通输入行为完全不变：刷新仍在 `runTurn` 里，失败照旧走 `turn:start` → `turn:finish(error)`；带 gate 的提交若在播报前的刷新抛错，则释放 turn lease 后原样抛出，不在磁盘上留下一个「有人在跑」的锁。
- 并发：从最后一次同步检查到 `running` / `runningAgents.add` 之间没有 await，所以两条同时到达的 `ifIdle` 提交只有一条能开起来，另一条拿到 `busy`（两条都通过 guard 也一样）。
- 包装层（`startAsSubmit`、`Application`/`headlessRuntimeServices` 的 `submit`、`submitAgentSessionInput`）只透传 gate，不做判断。
- message-queue 排不进单槽时必须回 `block`（`busy`），不能回 `handled`：那会让提交方拿到 ok，以为消息已排在队列里等着发，实际上被丢掉了——自动消息尤其隐蔽，界面上什么都不显示。

## 重试与中止

- 原样重发只在 provider 的 `withRetry`：最多重试 10 次，间隔 2/4/8/16s 之后封顶 30s（`core/retry.ts` 的 `REQUEST_MAX_RETRIES` / `requestRetryDelayMs`）。`isRetryableRequestError` 对断流等无状态码错误、408/425/429、5xx 和少数明确的网关读取类 400 重试；缺少必需请求头等确定性 400 直接失败，用户中止（`AbortError` / `AgentAbortError`）也不重发。插件降级到默认模型和下一轮重新调用 helper 是独立请求，不是 provider 重试。宿主不做整轮重试，已执行的工具不重放。
- 模型请求的重试与终态写本地诊断日志（`@packages/mica-diagnostics` 的 `agent` scope → `agent-*.jsonl`）：每次重试记一条 `warn request-retry`（`providerId / protocol / model / host / attempt / maxRetries / delayMs / attemptMs / requestMs / phase / status / code / name / error`），重试后成功记 `info request-retry-recovered`（`retries / durationMs`），最终失败记 `warn request-failed`。`phase` 由 `PiModelClient` 结合 `piTransport` 的响应头回调和本地的首字/增量状态判定：`before-headers`（未收到响应头）/ `before-first-byte`（流已建立、未出内容）/ `mid-stream`（已有增量）/ `idle-timeout`（180s 看门狗）/ `http-error`（有 HTTP 状态）/ `unknown`（协议未走注入 fetch，如 Google）。错误正文截断 300 字，不记录请求体、提示词或密钥。
- 每次重发都转成持久化的 `/retry` notice 和 `turn:retrying` 事件：正文写「第 n/10 次 · 将在 Ns 后重试」，附上 `describeRequestError` 的结果（正文 + HTTP 状态 / 错误码）。重试后的那次请求跑通（`AgentRuntime` 的 `onRequestEnd` 报 `completed`）就把**同一条** notice 就地改写成 `variant: 'success'` 的「重试成功（第 n/m 次）」；10 次用完仍失败则改写成「请求失败（已重试 n/10 次）」，不再另起一条 `/error` —— 一条红条加一条绿条会让同一段请求读成两件事。pi SDK 自动重试关闭，避免双层重试和不可见尝试。
- 展示端提供文本和思考回滚能力时（`registerTextRollbackConsumer`），失败那次已经吐出的正文与思考会先撤回再重发；没有回滚能力的消费者（助手子代理、压缩这类内部调用）保留已显示的部分，重发的正文接在后面。
- 流空闲超过 180s 视为超时（`core/streamIdleTimeout.ts`）：SDK 的超时只覆盖到响应头，网关握手成功却不再吐事件时由看门狗关流并抛 `TimeoutError`，交给上面的重试判定。
- 重试等待能被 abort 立即打断（`withRetry` 的 sleep 监听 signal），不必等满一个间隔。
- `captureClientSnapshot()` / `restoreClientSnapshot(snapshot, { preserveUsage: true })` 是插件改写历史时用的回滚点：只复制 provider 状态，不构建展示消息；restore 只回滚消息与推理，保留当前请求账本和 lastUsage，不重放 usage 事件。它不再服务于任何整轮重试。
- `turn:retrying` 不得投影为 Codex `error`，否则 desktop 会提前结束 run。
- 重试与失败写成 notice 存进 `conversationMessages`（`runtime/turnNotices.ts`），不进 provider history。同一 command 的提示走 `inPlace` 就地改写，不在正文提交后另起一条。
- `AgentRuntime.abort()` 递增 runId 并中止 controller；补写只传 `uncommittedResponseText`。
- 用户在工具迭代中间手动停止时，这一段不再从 provider 历史里删掉：`PiModelClient` 保存中断快照（助手消息含正文与 tool calls、已返回的部分工具结果），`preserveAbortedTurn` 用它写回，没跑到的调用补一条「用户手动停止了这一轮……需要时先检查状态再重新调用」的占位结果；正文已在那条助手消息里，不再另追加 `partialAnswer`。等待工具自己的中止结果（`wait_for` 的「等待被中断……可用 `wait_id` 续等」、`subagent_wait` 的「已取消等待……」）因此会留在上下文里，而不是只剩 SDK 补的 `No result provided`。
- headless 准备期还没有 Agent query controller，另以取 lease 前建立的 turn 取消标记覆盖 refresh、图片解析与异步准备钩子；停止不能被之后的 `reserveRunId()` 重新激活，终态与排队规则仍走现有 finalizer（见 `headless.md`）。
- `mica compact` 把进程 SIGINT / SIGTERM / SIGHUP 转成同一 `AbortSignal`，传入压缩服务与摘要子代理的 `query`；摘要中止或失败仍记实际任务状态与已产生用量，只有压缩成功且未中止才应用快照并保存会话。
- CLI、Desktop 和配置页启动时通过 `sessionServiceConfig.ts` 固定存储目标。显式 `MICA_SESSION_SERVICE_URL` 优先，只允许 HTTPS 或回环 HTTP，可配 `MICA_SESSION_SERVICE_TOKEN`；否则取 `mica-server` 插件的 `serverUrl` 与 `machineName`，使用 HTTP 或 HTTPS 直连。首次请求前 `POST /v1/machines/register`；同一机器重复登记是幂等的，断连、超时或 502/503/504 会重试一次。登记只是机器元数据，网络失败不会单独触发本地降级，后续设置/会话数据请求才是可用性判据。插件路径的注册及后续请求均不带认证头。设置 GET 使用相同的瞬时故障重试；写请求不盲重放，唯一例外是 checkpoint 用同一 `idempotencyKey` 重放一次（服务端按收据返回已提交的 revision，不是第二次写入），重放的超时预算与首发相同，错误里的 `(attempt n/m)` 必须如实反映这次重放。空地址选本地；启动装载配置时远程数据请求在重试后仍失败，本次进程才改选本地 SQLite 并明确警告云端会话不可见、本次会话与配置改动只留本机，保留插件配置供下次重试，不在会话中途切换后端。显式 `MICA_SESSION_SERVICE_URL` 不参与这套回退：它由脚本、CI 或运维指定，失败就该报错，否则测试会静默读到另一份数据库。降级后 `sessionServiceChildEnv()` 给子进程显式空 URL 与本地目标，子进程不会从插件设置重新选回远程。Desktop 保存 `mica-server` 的地址或机器名后，会在当前轮结束、宿主空闲时自动重启运行时并重新加载页面；CLI/TUI/独立配置 worker 仍须重启，且任何模式都不在进程中途切换后端。启动失败时可运行 `mica --config-web-worker`，在打印的本机修复页面改正插件设置。Desktop 子进程复核父进程选择的目标，云模式仍需 `MICA_CLI_PATH` 和 app-server 的 `sessionStorage: cloud-sql-v1` capability gate。`compact --tool-results-only` 的云端流程为 GET detail → POST lease → POST compact → finally release。
- 流迭代结束后仍须 `throwIfQueryStopped`，防止 SDK 吞掉 AbortError 后提交空 assistant 消息。

## Provider 与 Prompt

- `createModelClient` 为内置四协议创建 `PiModelClient`：`openai_chat_completions` / `openai_responses` / `anthropic_messages` / `google_generative_ai`。配置协议仍显式声明，不按 `api_base` 猜。
- provider 的 `headers` 由 `piModel()` 写进 `Model.headers`，pi 的四个协议都会把它合并进默认头。插件 helper（`apps/cli/src/plugins/pluginModels.ts`）把 `readActiveProviderConfig` 解析出的目标连同请求头一起传给 `runModelTextRequest`，与配置页「测试连接」一致。降级时按默认目标重新解析，不混用两家的头；插件直传 `baseUrl` 时不读服务商配置。不要把请求头放进 helper 轨迹或为某个厂商补造标识。
- OpenAI Responses 请求按当前 Mica 会话带 `session-id` 请求头：值是该会话 id 的稳定 SHA-256 摘要（不暴露原始 id、不随机），由 `SessionController` 绑定给 `AgentRuntime` 的解析函数在每次实际 HTTP 请求时读取，所以 TUI 切会话、resume、新会话与子会话/独立宿主各自发送自己的值，同一会话的工具迭代、重试和恢复保持不变。不要改传 pi 的 `options.sessionId`：那会同时改写 `prompt_cache_key` 并添加 pi 自己的 `x-client-request-id`。不修改请求正文；provider `headers` 已有显式的线程或会话标识头（`session-id`、`session_id`、`x-session-id`、`x-opencode-session`、`x-thread-id` 等）时保留用户配置、不再注入；其他协议和无会话的调用不带这个头。
- `piTransport` 调用 pi-ai 的 API 实现，pi 负责 wire 编码、SSE、工具参数增量 JSON、签名重放、多模态结果转换与缺失工具结果修复。`PiModelClient` 只保留共享业务循环、权限/调度、重试回滚、图片字节预算和用量归属；`PiHistoryNormalizer` 提供唯一展示投影。runtime 不拼厂商请求。
- `executeProviderToolCalls` 把连续只读工具与 `Agent` 调用并发，写/执行工具作为串行屏障；结果按调用顺序回填，每组前后检查 abort。
- `readOnly: true` 同时允许并发与安全重试，工具必须无共享可变状态。
- 含命令支路的问答工具整体保守标为非只读，不能把用户已批准的执行重放；执行 cwd 在提问前按发起 owner 捕获，signal 贯穿等待、各项执行和子进程/进程组回收。正常纯问答仍在同一次迭代继续，不增加消息或改变流式路径。
- 多模态工具结果统一存为 pi `toolResult` 的 text/image 块，目标协议转换由 pi 负责。UI、日志只取文本投影。
- 两种运行模式的 `[Image](路径)` 都先经 `parseImageRefs` 转成多模态块；headless 直接导入 `mica-ui/utils/imagePaste.js`，避免引入 React/Ink。
- 运行中改写只能经 `rewriteIterationMessages` 改共享循环的本地数组；钩子输入是 pi 消息，不含 system prompt。每次发送由 pi 组装 system 与工具声明。
- Pi 恢复或提交历史时会截短过长的工具结果。`onHistoryReduced` 将改写后的上下文标为估算，下一次请求回执更新实测值。
- `AgentRuntime` 在 provider 的 `onPayload` 回调暴露的实际工具 payload 到达时，按工具名对 registry 元数据做精确匹配，记录 `lastToolSchemas` 的 `{ name, source, server?, tokens }` 精简估算；未匹配名称按 `other`，不从 MCP 工具名猜 server。该记录只随会话 checkpoint 存档，不替代 provider usage，也不保存完整 schema。
- 无视觉模型由 pi 的发送转换降级图片；持久化历史保留原图。
- 图片有三道闸：**工具/输入准备** `prepareImageForApi`（`mica-common/image.ts`）统一识别实际格式、校验正尺寸；PNG 完整解码验证，长边压到 1568，再无损重编码。PNG 源图超过 16,777,216 像素在分配前拒绝，inflate 输出不能超过头部声明的扫描线长度；不支持的 PNG 编码变体仍可在 8192 长边以内透传，损坏数据不回退。JPEG/GIF/WebP 不重编码，但都检查长边 8192（WebP 覆盖 VP8/VP8L/VP8X）。MCP 图片逐张走同一准备入口，缩放时附原始/实际尺寸与分段查看提示，单图失败只替换该块。**请求副本准备** `createRequestImagePreparer`（`mica-agent/providers/imageBudget.ts`）覆盖旧会话与插件工具图片，失败换成可操作的占位文本，不改落盘历史；query 内用弱引用缓存避免工具迭代重复解码，纯文本不增加异步等待。**字节预算** `applyImageBudget` 在请求准备前后运行，正文（文本 + 内联图片）上限 20MB、单张 6MB，优先保留最新图、被移除图留说明；先限字节避免解码本就会丢掉的图，后限字节覆盖缩放及占位文本后的实际载荷。尺寸、解码资源与字节预算分别兜底，不能用 token 预算替代。参考与取舍见 `docs/image-processing.md`。
- Responses 带 reasoning 参数时请求 summary 与 encrypted content；签名、原生 item ID 和工具关联保存在 pi assistant 消息中，同模型重放由 pi 处理。思考显示按内容块 checkpoint，和协议重放数据独立。
- `buildSystemPrompt()` 始终以 `mica-agent/prompt/system.md` 构建固定的 `<system>` 默认正文，不接受 `baseSystemPrompt` 覆盖；内置 `default` 只读，Role 页面展示其正文。磁盘与插件的非默认 role 统一通过 `rolePrompt` 追加为紧接 `<system>` 的 `<role>` 段，两段同属 system prompt，默认角色不重复追加；cwd 的 `AGENT.md` / `AGENTS.md` 合并注入，路径按 live cwd 解析。会话角色名是**配置**：`loadSnapshot` 与 `resolveCurrentRole` 解析不到它时只保留默认正文、不追加 Role，但绝不把名字改写成 `default`（插件 role 由插件 setup 之后才发布，那一刻查不到很正常；改写会让下一次保存真的把角色丢掉）。`agent.role` 因此报配置里的名字。
- base prompt 只放通用协作底座：通用助手身份、指令与事实边界、工具与权限、任务推进与成果保护、验证与沟通；专业职责与工作风格由 Role 补充，不替换通用约束。工具用法与计划纪律由对应工具描述提供；额外策略或动态事实由对应插件注册 `ctx.prompt.section()` 注入，随插件停用一起消失——不要为了「提示词完整」把工具用法抄回 base。
- 工具用法（参数、超时、并发、等待语义）只写在工具 schema 描述里，base prompt 不重复：两处都写必然漂移，且每次改工具都在改 prompt cache 前缀。
- skills 只以索引进入 system prompt。`default-inject: false` 的 skill 在未显式开启注入时从索引中隐藏，仍可通过 `skill` 加载。无会话的提示词构造遵循同一默认值。`loadedSkills` 只控制工具可见性，清空或切换会话时清除，同一会话刷新时保留。
- 提示词段落可声明只用于展示的 `label`，归属名称由 manager 传入快照的 `pluginName`；不改变控制键、XML 或稳定前缀。
- 每次提示词注入都有 XML 边界：项目文件各用 `<document source="…">`，插件只通过 `ctx.prompt.section()` 注入，由宿主生成 `<injection source="plugin" plugin="…" section="…">`；`system-prompt:build` 不再支持。正文允许语义 XML，动态数据必须转义；外层标签由宿主保留。子代理规则、角色与插件独立模型请求也分别包装，来源属性保持稳定，不含轮次随机值。
- 段落会**每轮重渲染**，所以「随环境变化」的事实要自己控制代价与位置：没有内容就返回空串（`session-autonomy` 的 `concurrency` 段落在没有同 cwd 并发会话时是空的，平时不占 token），变化内容放 order 大的那一端，别把随进程/会话起落的内容塞进前缀，否则前面稳定的段落跟着一起让 prompt cache 失效。反过来，**也不必为了缓存把该更新的内容一直冻着**：只要避开「每轮都变」，按低频阈值更新是可以的（Thread 的快照就是按 `thread.md` 的 `meta.updatedAt` 判断：1 小时内不动，超过 1 小时下一轮开始前（`turn:before`）用最新文件替换）。**并发这类事实必须由宿主主动注入，不能只留一个工具等着模型「怀疑了才查」**：真实事故里主会话全程确信那些改动是自己的子代理写的，一次都没调用过 `session_peers`。
- `AgentRuntime.setCapabilities()` 保存会话开关；prompt、工具定义与执行校验读同一份状态。未定制的会话跟随 `config.capabilityDefaults`，`resetCapabilitiesToDefaults()` 回到跟随默认。Skills 的开关是「默认注入」：关掉只是 `AgentRuntime.availableSkills()` 的过滤把这条 skill 从 `<skills>` 索引里去掉（`skill` 工具显式点名仍可加载，输入框 `/` 仍列出全部 skill），委派子代理的系统提示词取同一份 `availableSkills()`；工具与 MCP 的开关仍然是停用。
- `createClientOptions()` 交出的 `toolFilter` 是「会话能力 ∩ 调用方过滤（子代理类型）∩ skill 门控 ∩ 会话条件」：注册时声明了 `{ skill }` 的插件工具，只有本会话加载过那条 skill（`skill` 工具执行时回调 `markSkillLoaded`）才进请求，`micaTools.getGateSkill()` 只回答归属、判定留在会话侧；声明了 `{ available(owner) }` 的插件工具按本会话的 owner 求值，返回 false 时不进请求（例如 Thread 工具只在绑定 Thread 的会话里注入）。工具列表本来就每迭代重拼，所以读完 skill / 绑定模式后的**下一次迭代**就能看到它；skill 加载状态只在内存里，恢复会话后重读一次即可。
- `AgentRuntime.inspectPrompt()` 通过单次来源渲染返回分段、完整预览与 `lastSent`，不修改真实发送存档。全局提示词控制由 `mica-config/promptControls.ts` 读取，每轮开始捕获并固定到该轮结束；空闲预览立即反映磁盘控制，工具迭代与请求重试不受轮中修改影响。无覆盖时提示词顺序和文本保持原样；段落顺序由 `orderPromptSections()`（`mica-common/promptControls.ts`）统一施加，`PromptControls.order` 为空即不重排，`system` 永远排在最前，未列入顺序表的段落（新插件注册的段落）排在已列出段落之后并保持原有相对顺序。

### 模型档位（effort）与上下文

- 档位名就是模型在 models.dev 声明的真实取值：`minimal`/`max`/`xhigh` 各是各的，不归一化、不落别名；只有开关的模型是 `none`/`on`，只声明 budget 或没有 reasoning 的模型没有档位。没有任何档位的模型不发推理参数，也不在 `/effort`、desktop 选择器里凑五档；models.dev 没收录的模型由 provider 的 `effortLevels` 声明档位。切换模型时 clamp 到该模型自己的档位并同步 context window。metadata 优先级：磁盘缓存（24h）→ 内置 models.dev 种子 → 在线刷新。
- 档位/上下文跟着「谁在服务这次请求」查：`getModelRule` / `ensureModelRule` 接受 provider 作用域（`{ id, api_base }`），缓存键带上 provider。同一个模型在网关（OpenRouter 的 `moonshotai/kimi-k3` 有 `none`）与厂商原生条目（没有 `none`）下的档位可以不同，只按模型名匹配会用错那一份。服务商在 models.dev 里收录了这个模型就以它为准（先认 `id`、再认 `api_base` 的主机名），否则仍按模型厂商的条目。
- 发给模型的是 `getModelRule(model, provider)` 的那份规则，界面显示的也必须是同一份：状态行按「模型声明的档位 + 模型默认档位」收敛（`resolveDisplayedEffort`），没有档位显示 `—`，不属于该模型的档位显示它自己的默认值——界面不能显示一个不会发出去的值。
- 档位解析分两条策略（`resolveRuntimeConfigOverride` 的 `effortPolicy`）：`mica exec --variant` 这类命令行显式参数走 `strict`，档位不合法就报错；客户端带上来的 model+effort（desktop 选择器、Codex 驱动的 thread/\* 字段）走 `clamp`，收敛到目标模型的档位或丢掉它没声明的档位，由 host 用 warning 说明实际发了什么。app-server 因此绝不能因为一个客户端档位起不来。
- 解析档位之前必须先 `ensureModelRule(model)`：档位集合来自 models.dev，磁盘缓存异步读，先算会把「只在缓存里、随包种子里没有」的模型判成没有档位。
- 档位的**字段名**跟着「谁在服务这次请求」走（`isGatewayEntry`）：厂商直连的条目（`deepseek-flash`）用 `thinking` / `reasoning_effort`，聚合网关的条目（`z-ai/glm-4.6` 这类带前缀的键）只能用 `reasoning.effort`——网关会静默忽略 `thinking`，推理照跑。两边一起发更糟，网关会先命中 `thinking` / `reasoning_effort` 而把 `none` 顶掉。
- models.dev 的档位是社区数据，未必等于某台网关的真实枚举（`openai/gpt-6.1-terra` 在一处声明 `none`，某台 codex 网关只认 low…max）。provider 用 400/422 明确拒绝本次带上的推理参数时，客户端丢掉推理参数重发一次，并经 `markEffortLevelRejected` 记住「这台服务商的这个模型不收这一档」，`resolveEffortParams` 之后直接不发——压缩摘要、起标题、子代理这些每次新建客户端、effort 又不是用户选的路径因此不会反复撞同一个 400。
- 模型列表全部来自统一配置文档里手填的 `providers[].models`：没有任何探测 / 拉取路径，配置页也不再提供「模型列表地址」。
