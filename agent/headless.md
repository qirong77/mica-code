# Headless 与 app-server

## Turn 执行

- `HeadlessTurnExecutor` 不触碰 Ink/UI；每轮顺序：取 lease → `refreshFromStore()` → 应用输入配置 → await `turn:prepare` → `reserveRunId()` → 保存用户输入；取锁失败返回 `busy-remote`。`turn:prepare` 给插件受当前 lease 保护的 `compactHistory` 能力，将当前压缩结果落盘并同步展示记录；只在持久会话触发。排队输入只在上一轮**完成**后才接着跑，中止/失败把它留在队列里可撤回（与 `message-queue` 插件的 `turn:after` 同一条规则）——否则点了停止会先停、再把排队的话发出去、再停一次。桌面宿主的 abort 强杀兜底只针对发起中止的那一轮（`run.aborting` + turn id），不能杀中止之后新起的轮次。
- 轮次之外的压缩（`runIdleMaintenance` 取 lease → 对齐磁盘 → 一个维护窗口 → `compactIdleSessionHistory`）**只写一次盘**：`mode: 'quick'` 的本地清理先在内存里暂存，`modelAboveTokens` 说估算（与 `afterTokens` 同口径，含系统提示词与工具定义）仍高于门槛才接着做模型压缩，两步都算完才 `loadSnapshot` + `saveCurrent` 各一次，`appliedModes` 说明实际压了哪几步。任一步失败或被取消、`shouldApply` 在两道核对（对齐磁盘之后、最终提交之前）里回 false（`skipped: 'changed'`）、估算没变小（`skipped: 'no-gain'`）都整体放弃：磁盘与内存都还是压缩前那份，`afterApply` 里写下的插件状态随回滚一起退掉；展示记录的组装与写盘被拒同样是失败并退回原历史。摘要那笔真实开销**不**跟着回滚（`subagentUsageHistory` 是同一个活数组），Stats 与插件归属照旧看得见。`scope: 'input'` 的外层窗口仅推迟客户端发送，停止与撤回仍可到达；内层压缩提交继续串行处理写请求。`turn:after` 可通过 `signal` 取消收尾期间的确认。插件从队列取回交接请求时同步推送最新队列。 同一时刻只允许一个空闲任务，正在跑、别的进程持锁、或刚有人按下发送都回 `busy`。
- 压缩窗口里插件的 `ctx.ui.notice` 也是这次提交的一部分：`createTurnNoticePublisher.transaction` 让它只进 notice 日志（不落盘、不推 `mica/notice/updated`），由那一次 `saveCurrent` 一起写下去；压缩失败就把这几条从日志里撤回。成功后客户端不靠单条推送，而是在 `active: false` 之前收到 `historyReplaced` 重载当前落盘记录——顺序不能反，否则排队的那条会先到。
- 桌面端点停止是「撤回排队 + 中断」一次动作：`chat:abort` 先经 `mica/queue/recall`（和本地 after_turn 槽）把排队消息取出来，随结果回给页面放回输入框，再发中断。取不到（已注入 / host 不响应）就留在队列里，中止后仍可按 Shift+← 撤回。
- 每轮都发 `turn:finish`，结果只有 completed / aborted / error；排队轮次同样逐轮取 lease。query resolve 后、异步 `turn:beforePersist` 后都复查 runId；失效统一进入 aborted 收尾。终态 finalizer 幂等：保存状态 → 释放租约/收尾子代理 → `turn:after` → `turn:finish`，终态 hook 抛错也不能漏发或重复发 finish。
- 每轮在取 lease 前建立独立取消标记，不能只依赖会被 refresh/prepare/重试改变的 Agent runId。取 lease 后先 refresh，以便准备期失败/中止也按最新历史收尾；图片解析、配置应用、`turn:prepare`、`turn:before`、`prompt:build` 及每次 reserve/run 前后复查取消。停止后即使准备 Promise 晚到也不再 reserve/run，仍走同一幂等 aborted finalizer；排队输入保留，下一轮使用新标记。不抢先释放仍在 await 的准备操作所持租约。
- 重试只有请求级一层（provider 的 `withRetry`，10 次、2s 起翻倍封顶 30s），执行器把它经 `turn:retrying` 通知客户端并保存 `/retry` notice；它只重发当前请求，不回放已执行的工具，所以跑过写操作的一轮同样允许重试。重试后的那次请求跑通（`AgentRuntime` 的 `onRequestEnd` 报 `completed`）就把**同一条** notice 就地改写成 `variant: 'success'` 的「重试成功（第 n/m 次）」，次数与错误原因原样留着：一条红条留在会话里会让成功的回合看着是坏的。用完 10 次仍失败则在同一位置改写成「请求失败（已重试 n/10 次）：原因」，不再追加一条 `/error`。改写都走 `notices.show`（落盘 + `mica/notice/updated`），位置不动。

## 装配

- `HeadlessPluginHost` 是 exec / app-server 共用的插件装配层；MCP 显式初始化，不注册输入框与命令 UI。用户插件（`$MICA_HOME/plugins`）只在常驻宿主装：`createHeadlessPluginHost({ loadUserPlugins: true })` 交出「重新扫描用户插件」的加载器（app-server 传 true、exec 不传），面板与桌面入口都靠它；加载与 `plugin-status.json` 的写入都由 manager 按 `pluginStateSync` 完成，启停走同一条路。
- 会话自治只保留 `session_peers` 与动态并发提醒；工具已有的静态用法不再单独注入。
- 应用独立托管的插件 MCP 不由 `HeadlessPluginHost` 再注册工具；桌面/Web 启动会话宿主时经 `--mcp-config` 传入同端口 `/plugin/<id>/mcp`，按普通 MCP 连接。TUI / exec 不自动启动应用服务，可显式配置已有 URL。
- `attachPluginLayer()` 同步替换 executor queue，避免插件写入与 loop 读取不同实例。
- `mica/turn/input`（`MICA_TURN_NOTIFICATIONS.input`）在插件发起的轮次启动**之前**发出，带展示文本；晚于 `turn/started` 会让页面把上一轮的文本当成本轮用户消息。

## 协议

- 保存型 `exec`、`app-server` 与 TUI 复用 `LiveTurnProjection` 发布本机只读进度（格式见 `storage.md`）。它按 250ms 合并变更，重试回滚沿用执行端事件，不改 stdio 协议；`--no-save`、空闲维护与只读查看不发布。
- `mica app-server` 是每会话常驻进程；stdin/stdout 使用 Codex v2 JSONL。framing 在 `mica-runtime/codexProtocol.ts`，事件投影在 `runtime/CodexProjector.ts`，任务快照投影（后台任务 / 子代理 / wait）在 `cli/taskProjection.ts`。
- 客户端模型解析前重读磁盘 providers（不重置会话 model/effort）；删除的服务商与非法模型选择报错，不能把旧选择静默发往其他服务商。统一 pi 历史支持在现有会话中跨协议切换模型，不再按旧 wire 历史限制切换。turn 即使没有模型参数也刷新并验证当前服务商。
- `--parent <sessionId>` 显式指定新子会话的父会话，写进会话文件的 `parentSessionId`。只对新建会话生效：resume 时以文件里记的那条为准。`thread/start` 的 `parentSessionId` 同样只被尚未落盘的会话采纳，且已有值时幂等——重复 startNewSession 会换掉会话 id，客户端手里那份 thread 就对不上落盘文件名了。
- `mica/sessionContext/updated` 在会话检查点写入成功后发送 `threadId`、`revision`、`contextUsage`、`contextWindowSize`、`lastUsage` 与 `cachedRate`。占用和回执分别传递，桌面据版本更新已打开的视图。
- `mica/*` 扩展通知直接送 renderer，不进 turn 重放缓冲：queue、tasks、history、capabilities、turn retrying、host maintenance。
- `turn/started` 与 `turn/completed` 都带 `emittedAtMs`（app-server 发出这条通知的 Unix ms），桌面宿主用它作为本轮 `chat:run-started.startedAt`，渲染层据此给用户行标发送时刻；`turn/completed.params.turn.completedAt` 是秒级的完成时间、`durationMs` 是本轮耗时。宿主从队列里起的轮次先发 `mica/turn/input`、紧接着才发 `turn/started`，所以收到 `mica/turn/input` 时不能沿用上一轮的 `startedAt`。正文完成时刻以会话记录里的 `finishedAt` 为准（见 `storage.md`），这两条通知只描述轮次边界。
- `mica/notice/updated` 在 `ctx.ui.notice` 的展示记录保存后即时推送 `{ threadId, notice: { role: 'notice', content, variant?, command?, status? }, replace: boolean, noticeIndex: number }`；`HeadlessPluginHost.onNotice` 是内部可选回调，exec 不传，第二参数为 `{ replace?, noticeIndex }`。`noticeIndex` 是保存后 `noticeLog().compose()` 中所有 `role: 'notice'` 行的 0-based 派生 slot，不是持久字段，也不改变持久结构或需要迁移。桌面端将其投影为普通 `notice` 事件（`text/variant/command/status/replace`，仅安全非负整数时带 `noticeIndex`），直接推送 renderer、不进 turn 缓冲；历史行按相同口径派生 slot，upsert 优先按 slot 幂等更新，既避免恢复期间 pending 终态与磁盘行重复，又保留同一 command 的多次历史。更新不重读会话、不轮询，也不借 `historyReplaced` 结束正文流。持久形态与插件 API 不变。命令型 notice（`ctx.ui.notice`）与执行器自己的 `/retry` 提示共用同一条写入口（`turnNotices.ts` 的 `publishTurnNotice`，宿主侧是 `HeadlessPluginHost.notices.show`），所以「在重试 → 重试成功」这种就地改写也会即时推到客户端。
- `mica/capabilities/get|set` 读写会话能力；运行中 set 返回 `ok:false`。get 额外返回 `prompt`（来源分段 / 下一轮预览 / 最近实际发送，段落 `label` 与可选 `pluginName` 提供可读展示，不改控制键和 XML）、`plugins`（当前 manager 装配记录与工具 / 技能 / 提示词归属）和 `mcpTools`（完整工具描述及 schema）；这些按需读取，不加入高频 capabilities 通知。全局提示词控制经配置页 API 写入 `prompt-controls.json`，不通过 set 改会话存档。
- `mica/input/activity` 是「用户在输入框敲了字」（不是提交）：宿主只把它翻成运行期事件 `input:activity`，由插件决定要不要动作。桌面端在 `ChatView` 里节流 2s 发出，没有常驻进程时 host 直接吞掉（绝不为几个按键 spawn 一个）；TUI 与 `mica exec` 不发。自动压缩不订阅它——轮次之外不压，只当「人在不在」的通用信号。
- `mica/input/focus` 是「焦点回到了输入框」（还没敲字）：同样只翻成运行期事件 `input:focus`。桌面端在 `ChatComposer` 获得焦点时发，并且只在会话没在跑（本页或其他进程都没在跑）时发。与 `input/activity` 一样，当前没有插件消费它。
- `turn/start` / `mica/turn/editMessage` 可传 role，由 host 在启动 turn 前应用；edit 时必须在 `loadSnapshot()` 之后应用。角色缺失只 warning 并保留原角色，不为切角色重建 host。
- `mica/sessionState/get|set` 读写**某个插件的会话级状态**（`pluginState[pluginId]`）。内核不解析那份 JSON：笔记这类形状由插件自己定义，桌面卡片与插件自己的 `ctx.sessionState` 读写同一份。落盘跟随本轮 checkpoint，不在 handler 里抢占 lease。
- `mica/session/cwd` 换本会话的工作目录（页面右下角那个项目路径）。宿主自己 `process.chdir` 并按新目录改已落盘的那份：盘上的 `cwd` 是 `process.cwd()` 的快照，页面直接改文件会被下一轮保存覆盖回去、那一轮也还在旧目录里跑。运行中拒绝（这一轮已按旧目录起了工具与 prompt）；`updatedAt` 不动（换目录不是会话活动，否则会话会被顶到 Recent 最前面）。桌面端 `chat:set-cwd` 优先交给这条会话的宿主，没人持锁才直接写文件，草稿（还没落盘的会话）不写。
- `mica/subagentTasks/list|detail|kill|restart` 管子代理任务：`list` 与每秒一次的 `mica/subagentTasks/updated` 快照只用于列表、且**只带运行中的任务**（`mica-common/subagentVisibility.ts`），`detail` 才带完整 timeline 并按任务记录回答，结束的任务照样查得到；`restart` 只在任务已停下、且能确认原执行进程已退出时接受（见 `agents.md`）。桌面端详情弹窗的「重启」按钮就发这一条。
- `mica/pluginPanel/view|action` 读一块插件面板的视图、转发一次动作（`pluginId + action/key/values`）；面板处理器活在常驻会话宿主里（插件就在那个进程），没有宿主时桌面端按需起一个。
- stdin 持续解析，请求由 `appServerRequestQueue.ts` 调度：写操作仍按到达顺序串行；只有明确只读的 `mica/pluginPanel/view` 可在维护窗口中越过当前耗时操作（最多 4 个并发），不能越过更早排队的写操作。后续写操作等已启动的视图完成，避免切会话时旧视图读到新身份；EOF / shutdown 等已接收请求结算后再释放宿主。面板查询和菜单动作的限频 `app-server/request.slow` 分开记录排队与执行耗时，不将压缩期间的等待归给插件视图。
- `mica/ask/updated` + `mica/ask/answer` 是插件「问用户一个问题」的那一对：前者推当前待回答的选择题（`ask` 为 `null` 表示已经结束），后者回 `{ askId, optionIds, custom? }`，宿主把它 resolve 给还在 await 的那个工具。**答题不产生 turn**，也不进事件缓冲——它只是让同一次迭代继续跑；`askId` 对不上（已超时 / 已被中止）回 `ok:false`。`turn/interrupt` 与轮次结束都会把还在等的问题按 `aborted` 结掉，界面上的卡片跟着撤掉。等待期间宿主把会话文件顶部的 `awaitingInput` 写成 `summary`，侧栏据此在列表里提醒。
- `app-server --ask-host` 是「这个宿主有能回答提问的客户端，但不是桌面端」：`runAppServer` 只把 `asks` 交给插件层（`ctx.ask`，以及 `mica/ask/answer` / `mica/ask/activity` 两个处理器），**不**打开桌面能力面（`desktop`、面板仍只跟 `MICA_PLUGIN_DESKTOP_HOST`；会话菜单见下一条）。`cloud-sync` 的远程会话宿主用它，让控制端能回答执行端抛出的提问。走命令行而不是环境变量：插件派生的 `mica app-server` 子进程会继承环境却不会继承参数，问不到人的子代理因此拿不到 `ctx.ask`。
- `app-server --session-menu-host` 是「这个宿主能把会话菜单动作转发给一个真实客户端，但不是桌面端」：`createHeadlessPluginHost({ sessionMenuHost })` 只多开 `ctx.sessionMenu` 这一面（插件注册处理器 + 协议层转发一次动作），**不**给 `desktop` 身份、面板、桌面入口——那些要真的有人画。桌面宿主（`MICA_PLUGIN_DESKTOP_HOST=1`）本身也是会话菜单宿主，两份入口指向同一张 `PluginSessionMenuRegistry`，旧插件的 `ctx.desktop.sessionMenu()` 照旧。需要菜单的插件写 `requires: ["sessionMenu"]`（`session-compact` 已改），只写 `desktop` 的插件在这个宿主里仍整插件跳过。
- `mica/sessionMenu/run` 转发一次会话菜单动作（`{ pluginId, action, threadId? }`），插件回 `{ outcome?, code?, copyText?, message? }`。`threadId` 指名要动哪条会话：带了就必须等于这个宿主正在服务的会话，`--session-menu-host` 还**强制**要带（远程客户端手里可能有好几条会话，不指名就可能压错一条），桌面端不带就是当前页签那条。`action` 只认清单 `desktop.sessionMenu` 里声明过的，没声明直接回 `{ ok: false, error }`，不转发给插件。`outcome` / `code` 按 `OperationOutcome` 原样带回（归一化只保留词表内的值），远程客户端据此分派 `busy` / `declined` 这类结果。处理器与面板一样活在常驻会话宿主里，没有宿主时桌面端按需起一个。
- 改名先找常驻 host 调 `SessionController.renameCurrent`；无 host 且无其他进程 lease 时才直接写盘。
- 新对话（还没有会话）改名 = 这条会话此刻就要存在：桌面端按需起常驻 host 让它把空会话连同手动标题落盘，回包里的 `sessionId` 立刻绑到页签上。手动标题（`titleSource === 'manual'`）的空会话不按草稿删——`saveCurrent` 与 `discardCurrentIfEmpty` 都跳过它，否则侧栏里刚命名的会话会在换会话/落盘时凭空消失。
- `mica/turn/editMessage` 把 provider history 截断到目标用户消息之前，再用新文本重跑；定位共用 `mica-common/promptText.ts`。启动失败恢复原快照。
- `mica exec` 默认人读文本，`--json` 为 Codex ThreadEvent JSONL；保留 codex-family 参数兼容（`--cd`、`-c`、`--` 与裸 prompt）。
- resume / chdir / MCP 初始化失败降级继续；只有 resume 失败发 Codex error。unhandledRejection 记 warning，uncaughtException 发 error 后退出。JSON-RPC 的明确拒绝和 dispatch 异常另记 `request.failed`，仅固定 method、阶段、随机关联 ID、错误码和分类，不复制 params、客户端 ID、错误正文或堆栈。

## 远程会话的执行端（`plugins/cloud-sync/remote-host.js`）

远程菜单宿主从启动目录和机器身份固定工作区。恢复、轮次开始与空闲维护读取磁盘快照时核对绑定。`action.run` 使用独立的动作回执。Commit 在 B 运行一次性插件命令，启动前按菜单绑定的 `sessionId` 核对当前磁盘记录，草稿直接使用已授权的工作区。已有会话被 B 删除、换目录或更换来源后，旧菜单要求重新选择项目和会话。三种压缩经原会话的 `mica/sessionMenu/run` 执行。

- 按**控制端给的 conversationId** 养常驻 `mica app-server`：一条 conversationId = 一条进程 = 一条 Codex thread，同一个目录可以并存多条互不相干的远程会话。`open({ cwd, conversationId, resumeSessionId? })` 复用同一条连接（并发 `open` 共用一次握手），`send` / `interrupt` / `answer` / `activity` 都作用在这条连接上，`close(conversationId)` / `reapIdle` / `disposeAll` 收尾。启动参数只有 `app-server --thinking --dir <cwd> --ask-host --session-menu-host`，环境里摘掉 `MICA_PLUGIN_DESKTOP_HOST`（也清掉可能继承来的 `MICA_PLUGIN_ASK_HOST`）。
- **绑定是固定的**：`conversationId` 一旦落到「某个目录 + 某条会话」，同一个 id 再拿别的 `cwd` 或别的 `resumeSessionId` 进来直接拒绝（不会换绑定、也不会偷偷新开一条）；显式 `close()` 才清掉绑定。进程被空闲回收或崩掉之后，`open` 必须带 `resumeSessionId` 才继续——少传就报错，不拿新会话顶替它。
- 续接**只认本机、本目录**：发 `thread/resume` 之前用 `remote-history.js` 的 `readWorkspaceSession`（`SessionStore.load` 核对持久化会话的顶层字段）核对——`originMachineId` 必须明确等于本机 `machine.json` 的 id，`cwd` 必须精确命中。**没有 `originMachineId` 的旧会话只能查看、不能续写**（可能就是从别的机器同步来的）。核对不过一律拒绝且不起进程；宿主回包的 `thread.id` 缺失或与被接的 id 不一致也算失败并关进程，绝不当成功。
- `connection.ask` 是 `mica/ask/updated` 的权威快照（`null` = 没人等了），同时以 `{ type: 'ask.updated', ask }` 交给上层，控制端重连读它就能重画卡片。`activity(connection, { askId, editing })` 把 `editing` 翻成协议里的 `active`（暂停 / 恢复提问超时）；控制端没来得及发 `editing: false` 就断线时，`open()` 复用同一条连接、`interrupt()` 以及收掉连接都会自动释放这个暂停（`releaseAskPause`），否则这一轮会永远卡在一道不会超时的问题上。
- 正文按 **item** 投影：`item/agentMessage/delta` 在连接里按 `itemId` 累积成 `connection.text`（跨工具分段时 `item/started` 换新 item、正文从空开始，不拼到上一条），按 `streamIntervalMs`（默认 80 ms，0 = 不节流）合并成 `{ type: 'text.delta', turnId, itemId, delta, text }`——`text` 是这一条 agentMessage 的完整正文，控制端按 `itemId` + `text` 整行覆盖即可；`turn/completed` 之前强制 flush，`mica/agentMessage/textRollback` 撤回并推 `{ type: 'text.rollback', turnId, itemId, length, text }`（只撤回当前 item），`item/completed` 的 `agentMessage.text` 是全文、覆盖累积值。
- stdout 按 `StringDecoder` 解码：多字节字符跨 chunk 时不会被劈成 Replacement Character。进程退出把还挂着的请求一律拒掉，`onClose(connection, reason)` 带 stderr 尾部；`close()` 关 stdin → SIGTERM → 3 秒后 SIGKILL（兜底定时器活到进程真的退出）。`interrupt` 只在 `turnId` 对不上（这一轮刚好自己结束了）时回 `false`，别的错误照旧抛出。
- 这些行为由 `plugins/cloud-sync/remote-host.test.ts` 用假 stdio 覆盖：握手与参数、并发复用、同目录多会话、绑定拒绝（换目录 / 换会话 id）、resume 的六种拒绝（未知 / 旧无归属 / 别的目录 / 别的机器 / 非法 id / 回包 id 不符）、崩溃与回收后必须显式续接、ask 往返与暂停释放、按 item 的流式合并与撤回、跨 chunk UTF-8、进程退出、SIGKILL 兜底、reap/dispose。
