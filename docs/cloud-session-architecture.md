# 会话存储架构：本地 SQLite 与云端 Session Service

本地和云端分别有自己的会话事实来源，不同步两份副本。云端为每个用户维护一个 SQLite 数据库。

## 目标

- session 正文可以被快速压缩并真实删除。
- token usage、计费记录、turn 统计和压缩统计独立保留。
- 每个用户一个 SQLite 数据库，服务端通过 HTTP API 访问。
- 大型工具结果和超长正文可放对象存储；图片和上传附件固定只在本机，SQLite 只保留引用占位。
- 数据库访问经过 Repository / Port 抽象；当前唯一支持的服务端数据库是 SQLite。
- 同步 SQLite 读写都在独立进程：只读查询使用进程池，所有事务、租约和配置写入使用唯一 writer。HTTP 主进程只负责路由、正文编解码和等待 IPC，不打开数据库。读进程崩溃自动重启，writer 卡死由服务监管器重启，写入完成后统一失效读缓存。
- 第一版不过度做安全设计：对象按明文保存，不做端到端加密；仍保留最基本的服务访问控制入口。

## 服务边界

```text
Mica Desktop / CLI / App-server / Plugins
                    │
                    ▼
          统一会话数据协议
     SessionController / StoreLike / Lease
             ┌──────┴──────┐
             ▼             ▼
   本地 SQLite          Session Service
 session + settings      每用户 SQLite
 account_usage           + 对象目录
```

UI、插件和 CLI 只使用协议层，不判断当前是本地还是云端。本地 adapter 直接打开 SQLite；云 adapter 使用 HTTP 和对象接口。服务端不让客户端直接打开云端 SQLite。

独立 Session Service 的参考实现位于 `apps/session-service`；该实现的进程绑定一个 `USER_ID`，不从请求体选账号。

### 存储选择

- **未配置服务器**：CLI、app-server、TUI 与 Desktop 使用 `$MICA_HOME/session.sqlite3`。列表、恢复和租约以本地数据库为准，不扫描旧会话快照或索引。
- **配置 mica-server**：设置 `serverUrl` 与 `machineName`，不填 token。非空服务器地址选择云模式；设备通过 `POST /v1/machines/register` 登记，名称由服务端保证唯一。这个接口是设备登记，不是认证，只用于可信网络。独立 Session Service 的既有鉴权不因这个插件而改变。
- 选择在启动时固定。启动装载配置时云端注册、连接或协议失败，改选本地 SQLite 继续启动（保留插件配置供下次重试，并明确告警）；运行期请求失败只报错，不切换到本地，也不双写。显式 `MICA_SESSION_SERVICE_URL` 不参与这层降级，失败即报错。

Desktop 云模式要求 `MICA_CLI_PATH` 指向支持 `sessionStorage: cloud-sql-v1` 的 app-server。

## 数据分层

### 本地 SQLite

- `sessions`：标题、cwd、状态、来源机器、父会话和 revision 的轻量投影。
- `session_snapshots`：当前完整会话快照，消息格式固定为 `pi-ai-v1`。
- `turn_leases`：跨进程写入租约和进程存活信息。
- `session_writes`：工具写入路径的有界归属记录。
- `account_usage`：没有会话归属的账号级插件请求。

本地配置单独落在 `$MICA_HOME/settings.sqlite3` 的 `settings` 表。

### Session Service SQLite

- `turns`：每一轮模型运行及其生命周期。
- `messages` / `parts`：规范化的 provider 历史与内容分片。
- `plugin_data`：每插件一个 JSON 命名空间，不由宿主解释业务字段。
- `usage_events`：独立的请求级账本，不随正文压缩删除。
- `usage_daily`：从账本维护的账号级日聚合，供统计页读取；原始收据仍是事实来源。
- `compaction_runs`：压缩操作、删除数量、去掉的逻辑载荷字节和前后版本；不是实际释放的磁盘字节。
- `session_leases`：session 写入租约。
- `change_log`：多设备刷新所需的变化记录。
- `object_refs`：对象 hash、大小、类型、引用状态。
- `app_settings`：账号级配置文档（`config`、`prompt-controls`，以及客户端自有的侧栏文档 `projects`、`session-tags`），每行一个 key + revision。
- `threads`：账号级 Thread 文档（`thread.md` + `meta.json` + `records/*.md` 的文本文件快照，`document_json` + revision），不随会话删除或压缩。

本地与云端配置使用同一个 revision/CAS 协议。

### 配置存储

配置是账号库里的一份文档（`settings://config`），和会话走同一个服务与 revision 语义。

- 云端模式：`GET/PUT /v1/settings/:key`，写入带 `expectedRevision`，冲突返回 409；
  每次成功写入追加 `change_log`，其他设备据此刷新。
- 本机模式（没有配置服务器）：同一份 key/revision 语义，
  落在 `$MICA_HOME/settings.sqlite3` 的 `settings` 表里，同样没有 JSON 配置文件。
- 客户端启动时装载一次（`packages/mica-config/configStore.ts` 的 `loadConfig()`），配置页与运行时
  读同一份内存快照；写回串行排队，冲突显式报错而不是覆盖。
- 配置页展示的位置是 `settings://config`，不是文件路径。`prompt-controls` 是独立 key、独立 revision。
- 技能、角色、插件设置、机器身份仍然是文件；它们不是账号配置文档的一部分。

### 对象存储

第一版使用服务端本地持久磁盘上的明文目录，不使用对象存储厂商 SDK：

```text
<data-root>/users/<user-id>/objects/<sha256 前两位>/<sha256>
```

对象由服务端根据内容 hash 命名，客户端不能决定物理路径。数据库只保存 hash、mime、size、object key 和引用关系。

适合放入对象存储的内容：

- 超大的工具输出或命令日志；
- 大型 JSON / provider 原始诊断载荷（只有确实需要保留时才写入）；

用户图片与上传附件不进入服务端对象存储；同一用户消息的文本 part 保存本机路径，
迁移后的历史图片另用受限的 `~/.mica/images` 本地缓存路径还原，
服务端只保留 `localOnly` 占位。历史版本里已经存在的对象仍可只读解码，但不是新写入路径。

小文本和短工具结果可以直接放 `parts.inline_payload`，避免所有文本都走对象存储。

上传采用“先写对象，再在 SQLite 中提交引用”的顺序。数据库事务失败时留下孤儿对象，由后台 GC 按对象表和文件 mtime 清理；删除引用后再删除对象文件，删除失败由 GC 重试。

## 压缩语义

客户端只有一套压缩语义，本地与云端不产生两个按钮或两套提示。插件/CLI 通过统一的数据协议
调用 `compactIdleHistory`；本地存储与 Session Service 各自在后面执行租约、历史改写和事务。
手动压缩使用带版本检查的 checkpoint，服务端在租约回执中通过 `sparseCheckpoint` 声明支持按工具调用身份原地更新结果。`clear` 模式保留未改消息，`strong`、`model` 模式提交实际改写的历史。通知、用量、压缩记录和消息在同一事务生效。`POST /v1/sessions/:id/compact` 仍供独立操作调用。

压缩是协议层的同一能力；云端事务不保存压缩前正文版本：

```text
BEGIN
  校验 session lease 与 content revision
  写入 compaction_runs
  删除选定的 message / part / object_ref
  将移除的对象引用标记为待回收（事务内不删文件）
  更新 session.content_revision
  写入 change_log
COMMIT
遍历无活跃引用的候选文件并 unlink；失败由维护任务重试
```

保留：用户正文、助手最终正文、turn 元数据、usage、压缩统计、插件会话状态。

可删除：工具调用、工具参数、工具结果、reasoning、旧图片、旧附件引用和大型中间响应。

SQLite 删除后的空闲页可复用，不承诺数据库文件即时缩小或备份同步擦除。对象分片阈值为 UTF-8 64 KiB。图片和上传附件固定只保存在本机，云端只写 `localOnly` 占位 part，不调用对象接口；超过阈值的文本与工具结果属于对话正文，仍可落到对象存储。每次 compact 清理至多 256 个候选，启动时及每 15 分钟维护；无引用的上传满 24 小时后纳入清理。每个账号目录必须只有一个拥有写权限的服务实例。

## 当前 API

客户端到 Session Service 的一方请求使用 `X-Mica-Wire: 2`：明文先 brotli 再用固定 `MICA` XOR 遮掩（`x-mica-wire-encoding: br`，不走 HTTP Content-Encoding），避免旧顺序「先 XOR 再压缩」把压缩率打掉一半以上（同一份 2.07MB 会话详情：367KB vs 807KB）。只支持 v2（其他版本 422），不做旧版兼容。该机制不是密码学加密，不替代 HTTPS；未带 wire 头的明文接口保留给健康检查和独立运维客户端。

- `GET /health`
- `GET /v1/sessions`，完整首屏可用 `limit=5000&sync=1` 获取版本，随后按 `since` 复验并合并新增、修改、删除和当前租约
- `GET /v1/stats`
- `POST /v1/sessions`
- `GET /v1/sessions/:id`
- `GET /v1/sessions/:id/history`，`meta=1` 随历史返回同版本的元信息
- `POST /v1/sessions/:id/checkpoint`，`toolResultUpdates` 只改保留前缀中的工具结果分片；`keepTurnTimings` 保留库中已有的 turnTimings；`release: true` 在同一事务里释放租约；metadata 不带时保留原 metadata_json
- `GET /v1/sessions/:id/meta`
- `GET /v1/sessions/:id/checkpoint-receipt?idempotencyKey=...`，只读复核 checkpoint 是否已经提交
- `GET /v1/sessions/:id/diagnostics`，不含正文的 revision、lease、turn、change cursor 与最近收据快照
- `POST /v1/sessions/:id/lease`（`warm: true` 申请可被真正 writer 直接接管的休眠预热租约；默认租期 30s，`409 lease_conflict` 的 `details.lease` 带当前持有者类型与 `expiresAt`）
- `POST /v1/sessions/:id/turns`
- `POST /v1/sessions/:id/append`
- `POST /v1/sessions/:id/usage`
- `POST /v1/sessions/:id/compact`
- `POST /v1/sessions/:id/fork`（可带 `fromMessageId`：只复制到该消息节点为止的前缀并挂成源会话的 fork 子会话；不带时整份复制）
- `PATCH/DELETE /v1/sessions/:id`
- `GET/POST /v1/usage`
- `GET /v1/machines`
- `POST /v1/machines/register`
- `GET /v1/machines/:machineId/relay/commands`
- `POST /v1/machines/:machineId/relay/requests`
- `GET /v1/machines/:machineId/relay/requests/:id`
- `POST /v1/machines/:machineId/relay/requests/:id/response`
- `GET|POST /v1/machines/:machineId/relay/requests/:id/events`
- `POST /v1/machines/:machineId/relay/requests/:id/finish`
- `POST /v1/machines/:machineId/relay/requests/:id/cancel`
- `GET /v1/changes`
- `POST /v1/objects`
- `GET /v1/objects/:hash`
- `GET /v1/settings/:key`
- `PUT /v1/settings/:key`
- `GET /v1/threads`
- `GET|PUT|DELETE /v1/threads/:id`

正文与压缩写入要求有效 `leaseId` 和 `expectedRevision`。`usage` 以收据唯一键去重，对象以内容去重；普通 append 不保证盲重试成功，响应丢失时重读 revision 和实体 ID。不缓存已删除的正文来应答重试。checkpoint 以 `idempotencyKey` 留收据：同一请求重放时返回已提交的 revision，不会二次写入（带 `release: true` 的那次重放只核对收据哈希，不再要求租约——租约已随提交删掉）。

客户端 `flush({ release: true })` 与在飞的 flush 并发时，释放请求会并入那一笔 flush 的下一张 checkpoint（同一事务删租约），不会因为「已无待写」被静默丢掉；带 `release: true` 的 checkpoint 提交后本地立刻停止这一轮 flush 循环，在飞期间才 stage 进来的写入留给下一个租约（不能拿服务端已经删掉的租约再写，也不能把收尾判成保存失败）。

机器中继由运行中的每台 Mica 主动向 Session Service 长轮询。桌面端正常每 4 秒发送一次心跳，同一时间只允许一个在途心跳。网络失败后约 1 秒重试，服务端仍按 12 秒判断离线。远程窗口从当前电脑加载 UI；
`/api/*`、`/plugins/*` 与 SSE 事件经 `/remote-runtime/:machineId/*` 转成中继请求，由目标电脑的
运行时本地执行并回传。中继队列只存在服务进程内存中，不持久化请求正文；服务重启、目标离线或
请求超时会显式中止，不会退回当前电脑执行，也不会写入另一份会话数据。

`GET /v1/stats?from=YYYY-MM-DD&to=YYYY-MM-DD` 是只读投影：服务端直接在 `usage_daily` 上按会话、本地日、模型和来源聚合所选区间，响应中不包含逐条收据；`activity` 另给完整历史每日一行的紧凑汇总，维持日历与连续活跃天数。省略日期参数时才返回全部会话明细；非法或反向区间返回 422。桌面端只按已选区间渲染，不会为了默认 7 天视图下载全部历史。

## 当前约束

- 云模式已覆盖 CLI、headless、TUI、Desktop 与插件历史读取；没有第二套 session controller。
- 插件通过 `historicalSessions.listRecent/get/listChildren` 读取会话，不接触本地文件或云端 URL 拼接。
- 无会话用量和会话内用量使用同一套统计投影；本地与云端统计页不维护两套图表口径。

## 云模式运行边界

- 云端 SQL 是唯一事实，客户端进程退出后从云端恢复。没有服务器配置时，等价事实由本地 `$MICA_HOME/session.sqlite3` 提供。
- 当前轮次在模型和工具本机执行，完成 checkpoint 后才认为已持久化；网络失败不会偷偷写入本地。
- `usage_event` 与 transcript 分离。主请求、插件、helper、delegation 和压缩 helper 都可以写云端账本，session 压缩或删除不删除账单。
- 工具任务快照仍按插件能力逐步接入；已删除 transcript 不会复制到插件状态。大工具输出通过 object hash 引用；图片和上传附件只在本机，云端保存占位与本地路径文本。
- 当前对象存储是服务端明文本地目录；后台维护清理未引用对象，SQL 引用事务与文件回收分开完成。

## 审计边界

- 列表只读元数据投影；会话历史和元信息由协议层返回，UI 不解析存储格式。
- raw provider usage 不落盘；主请求、插件、helper、delegation 与 compact helper 都归入统一来源口径。
- 插件状态和会话级覆盖保存在会话快照中；删除会话不会删除独立 usage 账单。
- 已支持的存储只有本地 SQLite 与 Session Service 的云端 SQLite。
