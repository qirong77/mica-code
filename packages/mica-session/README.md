# mica-session

`mica-session` 是 Mica Code 的会话持久化包，负责保存、读取和列出 agent runtime 快照。

没有服务器配置时，本地会话事实保存到 `$MICA_HOME/session.sqlite3`（未设置 `MICA_HOME` 时为
`~/.mica/session.sqlite3`）。在 mica-server 中填写非空 `serverUrl` 后，`micaSession.createStore()`
改用 Session Service 的云端 SQLite 镜像：session/usage/plugin state 通过 lease + checkpoint 写入，
客户端不创建 session JSON、索引或 turn lock。两种模式都不读取或迁移旧 JSON。

## 主要能力

- 云端 `CloudSessionStore.flushCompaction(id, mode)` 在现有租约下等待已暂存的压缩结果提交，`mode` 为 `clear`、`strong`、`model`。普通保存和压缩共同维护同一份消息摘要，若会话版本或用量条数改变，下一次取租会重新加载。`CloudSessionClient.list(5000)` 自动使用连接内目录增量，返回给调用者的仍是合并后的列表页。

- 压缩后的 `displayUsage` 记录估算值、覆盖的消息数与最近回执 ID，重读和继续会话时可复用这一边界。
- 界面通知（`role: 'notice'`）的可选纯文本 `title` 与 `command`、`status` 一同保存在消息元数据中，不进入模型消息。

- 创建会话 store：`micaSession.createStore()`。
- 创建会话 ID：`micaSession.createId()`。
- 读取最近会话列表：`store.list(limit)`。
- 加载指定会话：`store.load(id)`。
- 保存会话快照：`store.save(session)`。
- 本地 `store.replaceValidated(id, content)` 用于设置页保存整条会话，并保留来源元数据。
- 使用 `micaSession.acquireTurnLease(id)` 获取本地写入租约。拿不到租约返回 `null`；`isHeld()` 核对租约归属，`release()` 只释放自身持有的租约。执行端可用租约上的 `publishLive(display)` 发布有界的运行中展示数据。
- 删除本地会话：`store.delete(id)`；先取得同一把写入租约，已有 writer 持锁时返回 `false`，不会清除其锁或会话数据。云会话的修改和删除走服务 API，不操作本地镜像。
- 列出本地会话的租约：`listSessionTurnLeases()` 读取 SQLite 中的租约及持有进程的存活状态。
- 列出本机会话写过的文件路径：`recordSessionWrite()` / `readSessionWrites()`（本地 SQLite 的 `session_writes` 表，只落本机，云模式本地 session 库不可用；不含文件内容与 shell 重定向）。
- 本机在场记录：`registerLocalSessionPresence()` 在拿到运行租约时登记 `$MICA_HOME/live/peers/<hash>.json`（sessionId / pid / cwd / title / role / model / startedAt），返回清除函数（按 token 核对，不清掉同一会话下一轮的登记）；`listLocalSessionPresence()` 读出仍存活的记录并按 pid 存活丢弃残留。本地与云模式都写，供 `mica peers` 命令、`session_peers` 工具与并发提醒使用，不查询云端。
- 查询最近更新的会话：`await listRecentSessions({ since, limit })` 按存储后端读取元数据投影——本地模式读 SQLite；云模式读会话服务的会话列表（`updatedAt` 落在窗口内、`running` 非真），并按本机身份（`machine.json` 的当前 id + `previousIds`）只留这台电脑写的会话，读不到身份时不按机器过滤。

## 使用入口

```ts
import { micaSession } from '../packages/mica-session/index.js';

const store = micaSession.createStore();
const sessions = store.list(10);
```

## 设计约束

- 本包只负责会话持久化，不直接调用 provider 或渲染 UI；本地与云端都通过同一份 store / lease 契约。
- 运行中展示是有界的派生投影，不是第二份会话事实；轮次结束后以 SQLite checkpoint 为准。
- turn lease 是「某个进程正在跑这一轮」的唯一跨进程事实来源；空闲实例不持有租约，因此不在 `listSessionTurnLeases()` 的结果里。云模式下租约在服务端，本机改由在场记录（上一条）判断哪些会话正在本机跑——由持有租约的会话宿主自己登记，不解析进程表，也不查云端。
- 会话 ID 进入 SQLite 查询前必须收窄，不把 ID 当路径拼接。
- 保存内容应是可序列化快照，便于后续 resume、fork 或 session graph 扩展。
- 当前 `snapshot.messages` 统一保存 `@earendil-works/pi-ai` 的 `Message[]`，每份快照必须明确写 `messageFormat: 'pi-ai-v1'`。协议只决定下一次请求的传输；跨协议切换保留消息、工具结果和签名。没有标记的旧 Chat / Responses wire 历史不再支持；未知标记或非法协议拒绝读取。
- `POST /v1/sessions` 会先建一条 `revision: 0`、`metadata: {}`、没有任何消息的云端草稿，首次 checkpoint 才写入完整 codec 元数据。解码器只对这种零消息草稿使用空快照默认值放行；一旦存在消息，仍严格要求 `codecVersion: 1` 与 `messageFormat: 'pi-ai-v1'`。
- `interruptedThinking` / `activeThinking` 保存完整思考边界的展示进度，四种协议都可用；恢复时仍核对 provider、协议、模型与 endpoint，避免把另一模型的进度接到当前思考。`activeTurn` 在 `running` 状态保留输入及提交标志，所有协议共用中断恢复规则。
- `turnState` 记录最近一轮是 `running`、`completed`、`aborted` 还是 `error`；旧会话缺少该字段时按 `completed` 读取。
- 列表里的垃圾会话（`list`/`listRecent` 不展示）指**占位标题 `Untitled session` + 无 user/assistant 对话 + 无 usage** 的空占位；`SessionSummary` 的 `hasConversation`/`hasUsage` 承载后两项。`turnState === 'running'` 的会话一律保留且照常列出：那是异常终止留下的、需要用户找回并续跑的会话。
- `listAllForUsage()` 只读取当前标记的会话。
- `snapshot.subagentUsageHistory`（可选）保存该会话 owner 发起的 subagent 任务 usage（逐条请求 + 任务元数据），包括 Agent 工具的子任务与 helper 子代理（commit message / compact 摘要）；`origin` 区分这笔开销的来源：`delegation`（主对话经工具委派，带 `initiatedByCallId`）、`plugin` + `pluginId`（插件自己的模型请求与它起的后台任务）、`helper`（内核后台助手）。三者共用同一份数组、同样计入会话开销，统计页按它分类。插件请求发起时绑定会话 id，等待期间切换会话后只更新原会话的用量；原会话被删除则不重建。旧快照缺少该字段时按空数组读取。fork 不继承它（也不继承 `usageHistory`），只继承描述继承上下文的 `lastUsage`。
- 新增会话字段时应明确版本策略和默认值。

## 目录说明

- `sessionStore.ts`：会话类型、store 契约、ID 创建和校验。
- `localSqliteStore.ts`：本地 SQLite 的连接与持久化。
- `liveSessions.ts`：运行中会话枚举（SQLite 租约 + 会话元数据）。
- `cloudLiveTurn.ts` 在云端 headless 轮次持有租约期间，通过 `$MICA_HOME/live` 下的私有 Unix socket 向同机桌面提供内存中的显示帧。跨机或通道不可用时只跟随云端已保存进度。
- `index.ts`：公共 API 聚合导出。
