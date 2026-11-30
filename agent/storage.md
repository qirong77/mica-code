# 配置、会话与存储

桌面设置与配置 Web 保存会话原始 JSON 时，均从盘上的记录核对 `originMachineId`。在控制端打开的外机副本可读取；需要修改时从原电脑的工作区执行。

- `MICA_HOME` 覆盖全部用户路径，默认 `~/.mica`；品牌目录经 `brand.ts` 解析。
- `$MICA_HOME/prompt-controls.json` 是全局提示词控制（version 1）：`disabledPlugins` 关闭整插件注入，`sections[id]` 保存可选 `enabled` / `content`，插件段键为 `plugin:<pluginId>/<sectionId>`，基础段键为 role / project-instructions / skills / context；可选的 `order` 是用户拖拽出来的段落顺序，只装可编辑段落（写 `system` 直接报错），不含它时提示词排列保持原样，空数组不落盘。缺文件等于无覆盖，损坏内容显式报错，写入先校验整份再以 0600 原子替换；每段最多 200000 字符、整份最多 1 MiB。固定 system 不接受覆盖。它不进入会话快照，不随 resume/fork 复制。
- `PersistedMicaConfig` 只存静态字段；运行时用 `stripRuntimeFields` 去除 provider/model/effort/contextWindowSize。新会话默认值唯一来自 `config.json.defaultModel: { provider, model, effort? }`；未配置取第一个启用 provider 的第一个模型，`providers[].disabled: true` 的服务商保留在配置里但不参与模型选择或请求；未填 effort 用模型默认档位；`providers[].models` 是纯手填数据，没有任何运行时拉取或缓存。`micaConfig.resetSessionModelDefaults()` 重读默认值，TUI `/new`、`/clear` 同样调用；恢复会话与显式选择保留自己的值。`storage.json` 不再读写目录模型偏好。
- 搜索配置只读 `plugin-settings/web-search.json`；`config.json` 里的 `searxngUrl` 不再读取。
- 配置迁移与语义校验统一在 `startup/validate-config.js`，配置页保存复用它。
- 仅当所有 provider 都没有 api_key 时，`envProvider.ts` 从 `OPENAI_API_KEY` / `OPENAI_BASE_URL` 合成运行时 provider；环境 provider 永不写回 config.json。
- session 是 version 1 JSON；模型历史固定为 `messageFormat: 'pi-ai-v1'` 与 pi-ai `Message[]`，不按 wire 协议存两份结构。这个标记与它被拒时的提示统一由 `packages/mica-common/messageFormat.ts` 提供（会话读写、`AgentRuntime.loadSnapshot`、`PiModelClient` 共用一份），不要在各处再写字面量。旧的 OpenAI 原生历史不再读取也不转换。新增字段要有版本策略、默认值与 sanitize，字段类型不对按损坏拒绝。
- `parentSessionId` 是顶层元信息（与 `cwd` 同级），记录「谁派生的这条会话」：`--parent`、`thread/start`、fork（父会话换成源会话）。非法值（非字符串、id 形状不对、自指）丢弃而不是拒绝整个会话——它只影响侧栏嵌套。`$MICA_HOME/session-index.json` 的版本号跟着升，旧索引直接重建。
- `originMachineId` 是顶层可选字符串，记录这条会话**在哪台机器上创建**（`$MICA_HOME/machine.json` 的 `id`）。它由 `SessionController` 在保存时补写：已有值原样保留（包括从别的机器同步来的），没有才写当前机器。它**不参与「内容有没有变」的比较**——否则每条早于本字段的会话都会在下次打开时被静默重写一次（revision 涨、mtime 变、同步再传一遍）；真正的保存仍然会把它落盘。旧会话的这个字段要等下一次保存才出现，同步层不替它猜归属。
- `$MICA_HOME/machine.json` 是**这个数据目录**的身份（`{ version: 1, id: uuid, name, createdAt }`），由 `ensureMachineIdentity()` 首次调用时生成。它与同步账号无关（换账号不换机器），也永远不参与同步——否则第二台机器会把别人的身份带过来。`machineIdentityPath()` 每次调用都重新解析 `MICA_HOME`，不要在模块顶层把它存成常量：测试与隔离实例会在导入之后才设置这个变量。
- 同步来的副本（`originMachineId` ≠ 本机）在桌面宿主里**只读**：`host/session-origin.js` 是唯一的归属判断，`chat:start`、运行面板与插件会话菜单（`ensureCapabilityRun`）、换目录 `chat:set-cwd`、压缩 `chat:compact` 都以它为准，`spawnChatHost`（起 app-server 的唯一入口）再兜一道。拒绝时返回 `{ ok: false, code: 'foreign-session' }` 与一句「回到原来那台电脑的工作区继续」的提示；查看（历史 / 元信息 / 恢复）不受限。缺 `originMachineId` 的旧会话按原路径当本机跑；但**有归属标记却核对不了本机身份**（`machine.json` 缺失 / 损坏 / 写不进去）时先补一个有效身份再比，补不出来就直接拒绝（`code: 'machine-identity-unverified'`），不能把已标注外机的快照当自己的。判断只读文件头（`session-file-head.js`），不解析整份会话；fork 一条副本会把它变成本机会话（归属改成本机），否则副本在本机永远打不开。
- Cloud Sync & Workspaces 沿用 `cloud-sync` ID、`plugin-settings/cloud-sync.json` 中的 `serverUrl` / `password` 和 `plugins-state.json` 中的本机启停状态。`syncEnabled` 默认开启，文件同步沿用 `plugin-data/cloud-sync/state.json` 中服务地址、账号和本机 ID 均匹配的游标。插件设置（含共享目录）、本机启停状态及 `plugin-data/**` 不参与同步。其他插件的设置与启停状态按白名单同步。
- 工作区连接意图和缓存留在合并插件自己的数据目录，按服务地址、账号和本机身份核对归属。旧 `remote-workspace` 的设置、连接意图和缓存不读取、不迁移，也不参与同步。升级后须在合并插件中显式重新选择共享目录并连接，已有会话仍保存在所属机器，可在那里继续。
- `plugins/cloud-sync/remote-history.js` 是给已连接同一账号的控制端的**只读**历史投影（`listWorkspaceSessions` / `readWorkspaceSession` / `readWorkspaceHistory`）：投影在会话所属的那台机器上做，只把有界文本经加密帧回给控制端，因此不依赖文件同步（关掉同步同样可用）。只认 `originMachineId` 等于该机器身份的会话（同步来的副本与无归属的旧会话都不算它的历史），`cwd` 与授权目录逐字相同（只忽略结尾分隔符）；边界按 UTF-8 字节算（单条 8 KiB、整份 32 KiB、一页目录 24 KiB，都在 96 KiB 的加密帧内），只交 user/assistant 纯文本，图片与工具明细不出去。
- `awaitingInput` 是顶层可选字符串（≤120 字符），表示「这条会话正在等用户做一个选择」（插件 `ctx.ask` 的 `summary`）；`turnState === 'completed'` 时读盘丢弃。它**不进快照、也不走完整保存**：`SessionStore.patchAwaitingInput` 只改这一个字段并原子写回，键位置固定在 `turnState` 之后、`snapshot` 之前——侧栏只读文件头 4KB，排在快照后面就永远看不到。绕开完整保存的原因是那一次保存会先过「还没有对话内容就别落盘」的保护，而提问恰好发生在第一个答案之前。写等待标记时借用本轮持有的 lease，空闲时须先取得 lease；另一个写者持锁时跳过。轮次结束时 `saveCurrent` 清掉它，改名（`renameCurrent`）不动它。
- 会话级状态都在快照里：`capabilitySelection` / `capabilitiesCustomized`、`pluginState`（插件自己的 JSON）、`pluginSessionSettings`（插件设置的会话覆盖，只存改过的键）。`startNewSession` 清空，resume/fork 沿用。`turnTimings`（最近 50 轮的耗时分解）是例外：它记录这条会话跑过的轮次，`startNewSession` 与 fork 都清空，读盘时坏掉的条目丢掉而不是判整份会话损坏。
- `snapshot.conversationMessages` 的用户行可带 `sentAt`、助手行可带 `finishedAt`（Unix ms）。`sentAt` 就是 pi 用户消息的 `timestamp`；`finishedAt` 是助手消息的 `timestamp`（请求开始）加 pi 的 `durationMs`（流创建到响应结束的单调时长）。只有记录里真有的才写：旧会话、没被 pi 计时的回复、中止后补的正文与合成文本都保持缺字段，读端显示「不知道」，不拿 `updatedAt`、文件 mtime 或当前时钟补一个。TUI 的 `uiState.conversationMessages` 在消息产生的那一刻记同一对字段（`LocalRuntimeController`），headless 落盘经 `agent.toConversationMessages()` 投影，两处都是宿主时钟，都不进发给模型的 provider 消息。`SessionController` 的 sanitize 会保留合法值、丢掉类型不对或非正数的值，不做迁移。
- Schedule 只存 `version: 1` 的扁平 `tasks`；读取、页面写入和导入都不保留旧 `plans/stages` 形态。Connections 只存 `{ version: 1, peers }`，不读也不写旧地址数组。
- `snapshot.systemPrompt` 是「最近一次请求真正发出去的 system prompt」的存档（角色 + 项目说明 + skills 索引 + 环境信息 + 插件段落），只给界面看，绝不用于重建请求——下一轮仍然现场拼装。写在 `AgentRuntime` 解析 `systemPrompt` 的那一刻，随 checkpoint 落盘；旧会话没有这个字段，界面如实说「没有记录」而不重新拼一份冒充。
- `snapshot.lastToolSchemas` 是最近一次 provider payload **实际带上的工具定义**的精简存档：`{ tools: [{ name, source: 'mcp' | 'other', server?, tokens }] }`。`tokens` 只是在 payload 上按本地估算器得到的近似值，不是 usage；完整 schema 不落盘。MCP 的 `server` 只接受 registry 对同名工具提供的原始元数据，不能从生成的工具名推断；旧快照缺失就显示「未记录」。它随既有 checkpoint 落盘，不在请求热路径增加一次整份会话写盘；进程在下一次 checkpoint 前异常退出时可能保留上一份记录。失败请求可能没有对应 usage，不能把两者当成精确配对；compact 不伪造新记录。
- `subagentUsageHistory` 独立于主 `usageHistory`；fork 清空两类历史，只保留描述继承上下文的 `lastUsage`。
- 插件模型用量按发起时捕获的会话追加。`SessionController.acquireTurnLease()` 显式登记该 controller 持有的租约；迟到用量只借用自己的句柄，否则异步等待写入者释放，再读取最新磁盘快照、只追加用量。不能用 PID 或 `agent.isRunning` 代替归属，也不能用 idle agent 的旧正文完整保存。记账不合并回已被截断历史移除的用量，不复活已删除的会话；新草稿的首笔用量可创建会话，有用量的空会话不作为草稿删除。`createPluginModels` 等待异步 recorder，记账异常只写日志，不重发已经计费的模型请求。
- 请求用量可选保存 `providerId`、`durationMs`、`firstTokenMs`、`responseWaitMs` 与成对的 `generationDurationMs` / `generationOutputTokens`。`responseWaitMs` 包含 provider 内重试；生成计时只量成功尝试首末非空正文增量，分子是 API 输出量扣除明确记录的推理 tokens 与首 token（至少 32 个非推理输出 tokens、两个正文增量、500ms，无工具或其它输出）。缺少推理明细不假设为零；旧形态不再支持，迁移将未配分子的旧时长归档为 `legacyGenerationDurationMs`，统计不回退；账本旧行原样留存但不采纳。`provider` 仍表示协议，不能当作服务商 ID。
- **不落盘 provider 的原始 usage**：聚合网关会在 `usage.attribution.items` 里逐条回传 token 归因（实测一份 1085 条、单条 247KB），没有任何消费方——界面与统计只读记录自身的 `inputTokens` / `cachedInputTokens` / `outputTokens` / `totalTokens`。provider adapter 只写 token 数字，不要为了「留着排查网关」再把原始响应体加回来。
- compact 保留 `lastUsage` / `usageHistory` 供 Stats 对账；界面 ctx 优先读 `displayUsage`。
- 整轮自动重试同样保留已经发生的请求用量；回滚 provider 对话不是回滚计费账本。显式 fork 仍遵守原有的用量边界，不借此补造历史消费。
- 无手动标题时取最后一条真实用户消息（最长 60 字符）；自动改名不得覆盖 `titleSource === 'manual'`。
- `$MICA_HOME/session-index.json` 是可重建缓存，不进 `sessions/`；索引 v3 记录读不出摘要的 `rejects`（id + size/mtime），避免每次全量重扫，并带上侧栏嵌套要用的 `parentSessionId`（v2 没有它，版本对不上就整份重建）。
- `sessions/.turn-locks/<id>.lock` 是跨进程写入的唯一事实来源（`wx` + owner pid 存活判定）；孤儿锁在 acquire 时回收。
- `SessionTurnLease.isHeld()` 逐次核对未释放且磁盘 token 仍属于该句柄；同 PID 的新 token 也属于另一 writer。Controller 借用与刷新前校验，失效登记清理后重新取得租约。`SessionStore.delete()` 也必须取得 turn lease，活跃 writer 存在时返回 false，不删除它的锁；删除的异常和缺文件路径都释放自身句柄。
- `sessions/.turn-locks/<id>.writes` 是这条会话「本轮写过哪些文件」的台账（JSONL，`{path, at}`，`sessionWrites.ts`）。它只服务一个判断：一批未提交改动属于哪个会话——`git status` 不记录作者，并发同 cwd 的会话之间只能靠它分辨。写入方是工具层的 `observeToolExecution`（`write_file` / `apply_patch` 的路径），`run_shell` 里的重定向看不见，所以它只是证据之一；读方是 `session_peers`，按对方 turn 的开始时间过滤。台账按行追加、超 128KB 压成最近 200 行，坏行跳过，任何读写失败都吞掉（辅助信息不该让工具报错）。
- 子代理任务只读写 `subagent-tasks/<sessionId>/<taskId>.json`，独立记录避免跨进程覆盖；旧 `<sessionId>.json` 数组不再读取或探测。
- 垃圾占位须同时满足：默认占位标题、无对话、无 usage；`turnState === 'running'` 永不隐藏或删除。
- 只读会话顶层字段（cwd、标题等）用 `host/session-file-head.js` 读文件头，不要为单个字段整份 `JSON.parse`：最大的一份会话 19MB（清掉 `rawUsage` 之前是 153MB，随对话长度这笔开销还会再涨）。
- TUI 空闲检测会话外部改动先看文件身份（设备/inode/大小/纳秒 mtime/ctime），稳定时不读正文；元信息变动才加载并核对内容，读取期间身份又变化则下次重试。`SessionController` 只保留快照 JSON 的短哈希与 cwd，不长期持有整份序列化 JSON；这不改变会话文件格式，也不替代跨进程 turn lease。
- 保存仍先读取盘上最新快照并合并元信息；状态、标题或消息/用量条数已变化时跳过全量 JSON 判等，无变化时先结构比较、再保留嵌套可选字段的 JSON 语义回退。思考 checkpoint 先比小字段，重复 checkpoint 不序列化整份历史。

- 插件嵌入对话使用运行时界面状态的新键 `pluginUi.conversation.<plugin>.<scope>`（version 1）：仅存当前选择与会话/node 指针、标题和时间，不存第二份正文。草稿沿用已有 `drafts`。按稳定业务 scope 分键，互不覆盖；旧笔记会话没有关联信息，不猜测迁移归属，普通会话历史保持不变。
