# 配置、会话与存储

本仓库只有两种会话存储模式，选择由宿主统一完成：

- **本地模式（默认）**：没有配置 mica-server，或 `serverUrl` 为空时，session、usage、插件会话状态和租约保存在 `$MICA_HOME/session.sqlite3`（默认 `~/.mica/session.sqlite3`）。
- **云模式**：在 mica-server 插件中填写非空 `serverUrl` 后，CLI、TUI、app-server 和 Desktop 使用 Session Service。客户端只保留内存镜像，服务端 SQLite 是唯一事实来源。

mica-server 只有 `serverUrl` 与 `machineName`，不配置 token。设备登记使用 `POST /v1/machines/register`，名称唯一性由服务端保证；这是适用于可信网络的设备登记，不改变服务端既有认证边界。显式 `MICA_SESSION_SERVICE_URL` 可作为开发时的地址覆盖，但没有地址时必须选择本地 SQLite。

图片与上传附件固定只在本机。云模式编码器给图片写一条 `inlinePayload: ''` + `metadata.localOnly` 的占位 part，从不调用 `POST /v1/objects`；本地路径留在同一用户消息的文本 part 中。历史旧形态已迁移到 `~/.mica/images/cloud-<sha256>.<ext>` 并写 `metadata.localPath`，解码器只允许读 `$MICA_HOME/images` 内的白名单图片类型；路径失效时还原成「图片仅保留在本机」标记，保证只有一张图的用户消息不会整条消失。服务端不再接受图片/附件的 `objectHash`。超过 `INLINE_MAX_BYTES`（64 KiB）的文本与工具结果属于对话正文，仍上传成对象；它们不是用户文件。

## 配置

- **没有应用配置 JSON 文件**：配置与提示词控制是 `config` / `prompt-controls` 两个文档，各有 revision。云模式通过 `GET/PUT /v1/settings/:key` 读写 `app_settings`；本地落在 `$MICA_HOME/settings.sqlite3` 的 `settings` 表。客户端启动时 `loadConfig()` 装载一次，之后读内存快照，写回串行排队、CAS 冲突显式报错。配置页展示的位置是 `settings://config`。Roles 页选择的新会话默认 Role 单独落在本机 `settings.sqlite3` 的 `default-role`，不写入云端 `config` 文档；Role / Skills 正文也始终是本机文件。
- **读设置缓存不等于切换会话后端**：云端设置 GET 瞬时失败在重试耗尽后读本机最后一次成功值，没缓存则返回缺省；写入不走缓存。设备登记请求断连或超时本身也不切换后端，登记的明确业务拒绝仍报错。只有 `loadConfigWithSessionServiceFallback()` 的启动装载最终抛错且使用插件地址时，才改选本地 SQLite 并告警，保留远程插件配置供下次重试。派生进程经 `sessionServiceChildEnv()` 继承选择；显式 `MICA_SESSION_SERVICE_URL` 不改选本地。任何模式都不在会话中途切换后端或迁移数据。
- `MICA_HOME` 覆盖全部用户路径，默认 `~/.mica`；品牌目录经 `brand.ts` 解析。
- **网络代理**是另一份本机设置（`$MICA_HOME/settings.sqlite3` 的 `network-proxy` 行，`{ mode: 'off' | 'system' | 'manual', url? }`，默认 `off` 与没有这项时一样直连）；不进账号配置文档、不随云端同步。`packages/mica-common/networkProxy.ts` 的 `micaFetch` 是所有出网请求（模型、会话服务、网页抓取、MCP/插件）的统一入口：每次解析前按 `settings.sqlite3`（含 `-wal`）的 mtime/size 刷新，别的进程（设置页）改了设置下一个请求即生效；已建立的连接不会自己换出口，设置页因此在一次真实变更写盘成功后弹窗询问是否重新加载当前页面。`system` 在 macOS 读 `scutil --proxy`（只认 HTTP/HTTPS 代理，`manual` 只接受 http(s) 代理地址）；desktop 8787 运行时（Electron-as-Node）用 `host/node-network-proxy.js` 的 CONNECT 实现注册同一个入口。设置页在「配置」页的「网络代理」区块（`readNetworkProxy` / `writeNetworkProxy`）。
- 提示词控制文档（version 1）：`disabledPlugins` 关闭整插件注入，`sections[id]` 保存可选 `enabled` / `content`，插件段键为 `plugin:<pluginId>/<sectionId>`，基础段键为 role / project-instructions / skills / context；可选的 `order` 是用户拖拽出来的段落顺序，只装可编辑段落（写 `system` 直接报错）。缺省即无覆盖，损坏内容显式报错，写入先整份校验；每段最多 200000 字符、整份最多 1 MiB。固定 system 不接受覆盖。它不进入会话快照，不随 resume/fork 复制。
- `PersistedMicaConfig` 只存静态字段；运行时用 `stripRuntimeFields` 去除 provider/model/effort/contextWindowSize。新会话默认值唯一来自配置文档的 `defaultModel: { provider, model, effort? }`；未配置取第一个启用 provider 的第一个模型，`providers[].disabled: true` 的服务商保留在配置里但不参与模型选择或请求；未填 effort 用模型默认档位；`providers[].models` 是纯手填数据，没有任何运行时拉取或缓存。`micaConfig.resetSessionModelDefaults()` 从当前文档重算默认值，TUI `/new`、`/clear` 同样调用；恢复会话与显式选择保留自己的值。`storage.json` 不再读写目录模型偏好。
- 搜索配置只读 `plugin-settings/web-search.json`；配置文档里的 `searxngUrl` 不再读取。
- 配置语义校验统一在 `startup/validate-config.ts` 的纯函数 `validateConfig` / `validateConfigText`，配置页保存复用它；文件级的"读盘→补默认值→写回"那条路径已删除。
- 仅当所有 provider 都没有 api_key 时，`envProvider.ts` 从 `OPENAI_API_KEY` / `OPENAI_BASE_URL` 合成运行时 provider；环境 provider 永不写回配置文档。

## 会话存储与租约

- 会话读写经 `mica-session` 的 store，不绕过 adapter 操作数据库。云端正文写入要求租约和 `expectedRevision`；冲突返回 409，不覆盖、不合并。
- 会话一旦存在真实 conversation message，`cwd` 视为执行目录绑定，不允许再修改；云端在 Session Service 事务边界拒绝，CLI/app-server 的本地与 `chdirOnly` 快路径也拒绝。需要换机器或目录时新建 session。
- 云端客户端的 Session Service 请求带 `X-Mica-Wire: 2`：明文先 brotli 再用固定 `MICA` XOR 做传输遮掩（`x-mica-wire-encoding: br`，不走 HTTP Content-Encoding）；服务端只认 v2（其他版本 422），没有旧版兼容分支。它只防止传输内容被直接读懂，不是密码学加密。顺序必须是先压后遮：旧顺序（XOR 在压缩之前）会把同一份 2.07MB 会话详情从 367KB 撑到 807KB。checkpoint 在客户端已有完整快照时使用 `?ack=revision` 只回版本号，避免压缩/普通保存后把整份详情再传回；无该参数的接口继续返回完整详情。
- 下一次 lease 的 `refresh()` 只在「本地投影 revision === 租约 revision，且本地账本计数 === 租约 usageCount」时直接复用（0 网络）。带本机图片占位（`localOnly`）的会话同样复用：wireDigests 按占位形态计算，复用不会改写服务端占位，也不再为一张图片整会话 GET detail + 解码/拉对象；本机图片留在当前宿主的上下文里，进程重启/resume 回读时按服务端占位形态还原。账本不完整（usage key 重复）或经历过 rebase 时仍在下次 lease 重读对账。
- checkpoint 的 metadata 按摘要拆发：`metadataDigest`（除 turnTimings 外）与 `turnTimingsDigest` 都没变时整个 `metadata` 不带（服务端保留原 `metadata_json`）；只有小字段变时不带 `turnTimings` 并标 `keepTurnTimings: true`，服务端在同一 UPDATE 里用 `json_set(..., json_extract(metadata_json, ...))` 把旧 turnTimings 并回去；turnTimings 变了才重发完整 metadata。
- 同一进程对同一会话的并发完整读取做 single-flight：冷启动时多个消费者同时恢复同一条大会话只发一次详情请求、共用同一份解码结果，避免几 MB 的重复下载。
- 列表读元数据投影，不扫描会话快照。垃圾占位须同时满足：默认占位标题、无对话、无 usage；`turnState === 'running'` 永不隐藏或删除。
- CLI 插件的近期历史列表在云端只读轻量 history 投影；404 跳过该条，不为列表改拉完整 provider 历史。其他错误仍交给调用方处理。
- 本地 SQLite 的 turn lease 记录写者；同 PID 的另一句柄也不能冒充写者。本地删除时若已有写者，返回 false，不删除他人的租约或会话。运行中展示是有界的派生投影，只展示回复尾部、思考与工具状态；读端核对租约与存档 revision，释放时清除。
- 云存储下，保存型 headless 轮次通过 `mica-session/cloudLiveTurn.ts` 提供同机只读进度。`$MICA_HOME/live` 必须为当前用户私有目录，Unix socket 按存储目标与会话 ID 隔离，只提供内存中的有界 `LiveTurnDisplay`。租约失效后停止提供内容，释放时关闭 socket。此通道不写会话副本、不传租约凭据，不参与运行状态判定。跨机器、Windows 或 socket 不可用时按服务端 checkpoint 查看进度。
- 「有人正在写这条会话」在两种模式下各有一次探测，结论必须一致：本地是 `turn_leases` 表 + 进程存活，云端是 `session_leases.expires_at`。云端的这个结论随 `GET /v1/sessions` 一起给（行的 `running: true`，桌面端投影成侧栏的 `remoteRunning`），不让客户端逐条探租约。判「正在跑」只认租约，不认快照里的 `turnState`——宿主崩溃后那个字段会一直停在 `running`，按它画呼吸灯等于让死掉的会话永远闪；过期租约不清扫，只按 `expires_at` 过滤。宿主退出（SIGTERM / stdin 关闭 / `shutdown`）由 `SessionController.releaseHeldTurnLeases()` 主动交还仍握着的租约、不等轮次 finalizer——否则正常收尾没跑到 release 时，云端租约要等 TTL（默认 30s）过期，期间新的发送都会拿到 `lease_conflict`。**两类伪租约不算「正在跑」**：`warm:` 前缀的休眠预热租约（input focus/activity 与轮次收尾签发，可被真正的 writer 接管，首次 checkpoint 或续租升级为正式租约）与 `idle:` 前缀的安静租约（轮次之外的维护写入：`runIdleMaintenance` 的压缩/迟到 notice 落盘、`writeCurrentAsync` 的 UI 动作保存、子代理 usage 记账、桌面端改名/删除/fork 的 `mutate`；仍是排他写锁，但 checkpoint 和续租都不摘前缀）。两者的租约行都不进列表行、`/v1/sessions/running` 与增量 `runningIds` 的 running / awaiting 投影——否则回答结束后的维护写入会把侧栏呼吸灯重新点亮。
- `session_peers` 与 `mica peers` 读同一份**本机在场记录**（`mica-session/localPresence.ts`，每条一个文件 `$MICA_HOME/live/peers/<hash>.json`）：会话宿主拿到运行租约时由持有进程自己登记（sessionId / pid / cwd / title / role / model / startedAt），释放租约时按 token 删除；进程崩溃留下的残留文件按 pid 存活判定丢弃。本地与云模式都登记（云模式下本地 session 库不可用，这份记录仍写本机），不查询云端，别的机器上的会话不会出现在这里。`session_peers` 另外从本地 `turn_leases` 报失效租约（云模式为空）；本轮写过的文件来自 `sessionWrites.ts` 的本地台账（本地模式可用，云模式本地 session 库关闭，没有这份数据），按对方开始时间过滤。写入方只能观察工具的 `write_file` / `apply_patch`，不记录 shell 重定向；它只是判断未提交改动归属的证据之一。
- `session_peers` 的 `hours` 窗口列出「最近结束的会话」：本地模式读本地 SQLite（`listRecentSessions`）；云模式没有本地 session 库，改读会话服务的会话列表（`GET /v1/sessions` 按 `updated_at` 倒序分页，翻到窗口外为止），只留 `originMachineId` 命中本机身份（`machine.json` 的当前 id + `previousIds`）的会话，跳过 `running: true`（还在持有租约）的；查不到时如实报错，不能报「窗口内没有会话」。别的电脑上的会话改不到这台机器的工作区，路径字符串却可能撞上，不能混进这份清单。
- `awaitingInput` 是顶层可选字符串（≤120 字符），表示会话在等待用户选择（`ctx.ask` 的 `summary`）；轮次结束时清除。单独更新标记可以绕开「尚无对话内容」的保护，写入仍受 turn lease 保护。

## 会话字段

- 版本 1 的 `capabilitySelection` 和配置文档的 `capabilityDefaults` 都可用 `enabledSkills` 记录默认不注入、用户显式开启的 skill 名称。省略表示没有额外开启项。与 `disabledSkills` 一样只保留去重后的非空字符串，冲突时关闭优先。界面读取的是结合技能目录计算的 `disabledSkills`，保存时还原为覆盖项。加载过哪些 skill 只在会话内存中记录。
- 模型历史固定为 `messageFormat: 'pi-ai-v1'` 与 pi-ai `Message[]`，不按 wire 协议存两份结构。格式标记与拒绝提示由 `packages/mica-common/messageFormat.ts` 提供；旧 OpenAI 原生历史不读取或转换。云端的 `revision: 0` 草稿在首次 checkpoint 前没有 codec 元数据且没有任何消息，解码器只对这种零消息形态合成空快照；只要存在消息，缺少当前格式仍拒绝。新增字段要定义版本、默认值与校验规则。
- `parentSessionId` 是派生会话的固定父标识：subagent 由 `--parent` / `thread/start` 设置，写入后不可由侧栏改动；从消息节点 Fork 出来的子会话同样固定挂在源会话下，并额外写顶层 `forkedFromSessionId`（侧栏据此标 `fork` 而非 `subagent`，对话可继续输入）。用户手动拖出来的普通嵌套不属于会话字段，存在桌面侧栏布局文档的 `projects.nesting`（`userData/session-projects.json`，随云端 `projects` 文档同步），见 `agent/desktop.md`。会话菜单的完整 Fork 创建顶层会话，不复制此字段；非法值或自指不作为有效父标识。
- `originMachineId` 表示创建会话的机器。宿主按该字段核对外机会话的编辑权限，不用云端最近写入者推测它。`$MICA_HOME/machine.json` 是本机数据目录的身份（`{ version: 1, id: uuid, name, createdAt, previousIds? }`）；`readMachineSelfIds()` 把 `previousIds` 算作本机。设备登记同时把 `previousIds` 写入 Session Service 的机器表，会话列表由服务端解析 `originMachineName`，另一台电脑不依赖本地 `desktop-machines.json` 的旧副本。`machineIdentityPath()` 每次调用都解析 `MICA_HOME`，不要在模块顶层缓存路径。
- 会话级状态都在快照里：`capabilitySelection` / `capabilitiesCustomized`、`pluginState`（插件自己的 JSON）、`pluginSessionSettings`（插件设置的会话覆盖，只存改过的键）。`startNewSession` 清空，resume/fork 沿用。`turnTimings`（最近 50 轮的耗时分解）是例外：它记录这条会话跑过的轮次，`startNewSession` 与 fork 都清空，读盘时坏掉的条目丢掉而不是判整份会话损坏。
- `snapshot.conversationMessages` 的用户行可带 `sentAt`、助手行可带 `finishedAt`（Unix ms）。`sentAt` 就是 pi 用户消息的 `timestamp`；`finishedAt` 是助手消息的 `timestamp`（请求开始）加 pi 的 `durationMs`（流创建到响应结束的单调时长）。只有记录里真有的才写：旧会话、没被 pi 计时的回复、中止后补的正文与合成文本都保持缺字段，读端显示「不知道」，不拿 `updatedAt`、文件 mtime 或当前时钟补一个。TUI 的 `uiState.conversationMessages` 在消息产生的那一刻记同一对字段（`LocalRuntimeController`），headless 落盘经 `agent.toConversationMessages()` 投影，两处都是宿主时钟，都不进发给模型的 provider 消息。`SessionController` 的 sanitize 会保留合法值、丢掉类型不对或非正数的值，不做迁移。
- `snapshot.systemPrompt` 是「最近一次请求真正发出去的 system prompt」的存档（角色 + 项目说明 + skills 索引 + 环境信息 + 插件段落），只给界面看，绝不用于重建请求——下一轮仍然现场拼装。写在 `AgentRuntime` 解析 `systemPrompt` 的那一刻，随 checkpoint 落盘；旧会话没有这个字段，界面如实说「没有记录」而不重新拼一份冒充。
- `snapshot.lastToolSchemas` 是最近一次 provider payload **实际带上的工具定义**的精简存档：`{ tools: [{ name, source: 'mcp' | 'other', server?, tokens }] }`。`tokens` 只是在 payload 上按本地估算器得到的近似值，不是 usage；完整 schema 不落盘。MCP 的 `server` 只接受 registry 对同名工具提供的原始元数据，不能从生成的工具名推断；旧快照缺失就显示「未记录」。它随既有 checkpoint 落盘，不在请求热路径增加一次整份会话写盘；进程在下一次 checkpoint 前异常退出时可能保留上一份记录。失败请求可能没有对应 usage，不能把两者当成精确配对；compact 不伪造新记录。
- 无手动标题时取最后一条真实用户消息（最长 60 字符）；自动改名不得覆盖 `titleSource === 'manual'`。云端的 `titleSource` 只在 checkpoint metadata 里，桌面侧栏手动改名要经 `PATCH /v1/sessions/:id` 同时写 `titleSource: 'manual'`（服务端并进会话 metadata）——只改标题列会让重载后的来源仍是 `derived` / `auto`，插件的自动改名就会把用户写的标题盖掉。

## 用量与压缩

- 云端三种手动压缩都须等待真实 checkpoint 确认。租约声明 `sparseCheckpoint` 时，以存档位置及 `toolCallId` 原地更新保留前缀的工具结果分片，和后缀、通知、账单及压缩记录一起提交。压缩冲突不自动覆盖，成功后保留新基线。大对象按哈希去重，每次保存最多 3 个并行上传，全部确认后才能引用。协议与分段计时见 `apps/session-service/README.md`。

- 云端正文与用量账本、turn 元数据、压缩记录分开；硬压缩不删账单，服务端大对象使用对象引用。
- 云 Session Service 的 checkpoint 使用稳定 `idempotencyKey`。客户端对超时/瞬时网络失败用同一请求重试；服务端已提交但 ACK 丢失时返回原 revision，任务不能因一次超时被终止。
- checkpoint 的两次写请求都没有 ACK 时，客户端用同一个 `idempotencyKey` 读取
  `GET /v1/sessions/:id/checkpoint-receipt` 复核服务端收据；查到 revision 就按已持久化继续，
  不再把「已 COMMIT、只丢了回包」误报成保存失败。`GET /v1/sessions/:id/diagnostics` 是不含正文的
  只读事故快照，返回 content revision、lease 类型/过期时间、最近 turns、change cursor 和最近收据，
  用来区分 stale host、lease conflict、ACK 丢失和普通网络失败。
- 云端轮次中的迭代 checkpoint 只把快照 stage 到内存并启动后台 flush（**最小间隔 4s** 节流并合并，连跑工具时不会每个 iteration 都占一次公网往返），下一轮模型/工具迭代不再等待公网 ACK；轮次最终保存不受节流限制、立刻落盘并等待全部在途写入，后台失败会在最终持久化边界显式抛回，不允许“界面完成但服务端没有”。
- 回合最后一次 checkpoint 带 `release: true`：服务端在同一个提交事务里删掉租约（幂等重放带 release 时只校验收据哈希、不要求租约），客户端 `lease.release()` 不再发 release 请求（`CloudTurnLease.markReleasedOnServer`）；该 flag 未生效（例如最终保存没有待写 stage）时照常回退一次 `POST lease {action:release}`。
- 云端写租约默认申请 **30s TTL**（续租按 TTL 的 1/4 计算，即每 7.5s 一次；进程被强退后最多阻塞下一实例约 30s）。客户端还会申请**休眠预热租约**：`POST /lease {ownerId, ttlMs, warm:true}`，服务端把 owner 存成 `warm:<ownerId>`（20s、不续租、到期自灭、不发 release）；别人真正要写时可以直接接管它（换新 token），它自己第一次 checkpoint 成功或续租时摘掉 `warm:` 前缀升级为普通租约。预热入口：输入框 `mica/input/focus`、`mica/input/activity`，以及轮次收尾（release 之后）。`acquireRuntimeLease` 命中休眠租约时直接 `claim`，不再多发一次 lease 请求。
- 网络失败默认重试，但只限幂等请求：GET；`POST lease`（同一 owner 重放只会续租或接管过期租约）；`POST release`（重放时已无租约也算成功）；带 `idempotencyKey` 的 `/v1/usage`；内容寻址的 `PUT /v1/objects`；带 `idempotencyKey` 的 checkpoint。`create` 是普通 INSERT，绝不重放：连接在 COMMIT 后断开时先按 id 读回并沿用其 revision，否则进程会留下一个「服务端有、本地以为没有」的会话，后续 lease 直接 404。`release` 未确认只记日志，租约会按 TTL 自行回收，不能因为一次断连把已完成的轮次报成失败。
- 无会话的一次性插件请求走账号级用量：本地写 `session.sqlite3.account_usage`，云端写 `/v1/usage`；统计层统一聚成 `ledger: true`、`id: null` 的按 cwd 行，不创建伪会话，也不再写 JSONL。
- `subagentUsageHistory` 独立于主 `usageHistory`；fork 清空两类历史，只保留描述继承上下文的 `lastUsage`（节点 Fork 取被复制前缀里最后一条用量，完整 Fork 沿用来源的 `lastUsage`）。
- 插件模型用量按发起时捕获的会话追加。`SessionController.acquireTurnLease()` 显式登记该 controller 持有的租约；迟到用量只借用自己的句柄，否则异步等待写入者释放，再读取最新快照、只追加用量。不能用 PID 或 `agent.isRunning` 代替归属，也不能用 idle agent 的旧正文完整保存。记账不合并回已被截断历史移除的用量，不复活已删除的会话；新草稿的首笔用量可创建会话，有用量的空会话不作为草稿删除。`createPluginModels` 等待异步 recorder，记账异常只写日志，不重发已经计费的模型请求。
- 请求用量可选保存 `providerId`、`durationMs`、`firstTokenMs`、`responseWaitMs` 与成对的 `generationDurationMs` / `generationOutputTokens`。`responseWaitMs` 包含 provider 内重试；生成计时只量成功尝试首末非空正文增量，分子是 API 输出量扣除明确记录的推理 tokens 与首 token（至少 32 个非推理输出 tokens、两个正文增量、500ms，无工具或其它输出）。缺少推理明细不假设为零；不从缺分子的旧时长推断生成采样。`provider` 仍表示协议，不能当作服务商 ID。
- **不落盘 provider 的原始 usage**：聚合网关会在 `usage.attribution.items` 里逐条回传 token 归因（实测一份 1085 条、单条 247KB），没有任何消费方——界面与统计只读记录自身的 `inputTokens` / `cachedInputTokens` / `outputTokens` / `totalTokens`。provider adapter 只写 token 数字，不要为了「留着排查网关」再把原始响应体加回来。
- 上下文展示读取 `currentContextUsage(snapshot)`。`lastUsage.messageCount` 定位请求后的助手回复，新回执附 `responseTimestamp`。匹配服务商、模型和 Pi 用量后，只估算回复之后的消息。压缩快照 `displayUsage` 保存 `totalTokens`、`compactedAt`、覆盖的 `messageCount` 和当时的 `usageId`，首个请求前的 ID 为 `null`。旧 v1 压缩记录用时间和恢复时的消息长度定位。新回执替代压缩估算，Stats 始终读取原请求账本。`contextWindowSize` 取自运行时完整服务商规则，缺少模型容量的快照省略该字段。
- 云模式的会话 meta（`getSessionMeta`）也按同一条规则出 `contextUsage`：`lastUsage` 认快照里的 `metadata.lastUsageKey`（主回执），找不到才回退到最新 `sequence`；直接取最新一条会把随后记账的子代理 / 辅助请求当成主用量，输入条和会话详情就对不上。`displayUsage` 有 `usageId` 时只在它等于主回执时作数（与 `packages/mica-context/contextUsage.js` 的 `activeDisplayUsage` 同一规则），没有 `usageId` 的旧记录才按 `compactedAt` / `occurredAt` 先后判断。轻量 history 只有 UI 行，占用读数用服务端 meta；完整解码的快照带 provider 消息，宿主在 `mergeServiceMeta` 里保留本地投影（含压缩后的尾部估算），不被服务端近似值盖掉。
- provider 请求级重试不会回滚已经发生的请求用量；回滚 provider 对话不是回滚计费账本。显式 fork 仍遵守原有的用量边界，不借此补造历史消费。

## 其它本机数据

- 桌面 Projects 的分组、归属和顺序是界面元数据，分组删除不删除会话；它们不表示会话的 `cwd` 或执行机器。
- 子代理任务只读写 `subagent-tasks/<sessionId>/<taskId>.json`，独立记录避免跨进程覆盖；旧 `<sessionId>.json` 数组不再读取或探测。
- Schedule 只存 `version: 1` 的扁平 `tasks`；读取、页面写入和导入都不保留旧 `plans/stages` 形态。Connections 只存 `{ version: 1, peers }`，不读也不写旧地址数组。
- 插件嵌入对话使用运行时界面状态的新键 `pluginUi.conversation.<plugin>.<scope>`（version 1）：仅存当前选择与会话/node 指针、标题和时间，不存第二份正文。草稿沿用已有 `drafts`。按稳定业务 scope 分键，互不覆盖；旧笔记会话没有关联信息，不猜测迁移归属，普通会话历史保持不变。

完整的表、对象、压缩和服务 API 边界见 [会话存储架构](../docs/cloud-session-architecture.md)。
