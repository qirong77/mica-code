# 会话存储架构：本地 SQLite 与云端 Session Service

本地和云端分别有自己的会话事实来源，不同步两份副本。云端为每个用户维护一个 SQLite 数据库。

## 目标

- session 正文可以被快速压缩并真实删除。
- token usage、计费记录、turn 统计和压缩统计独立保留。
- 每个用户一个 SQLite 数据库，服务端通过 HTTP API 访问。
- 大型工具结果、图片和附件放对象存储，SQLite 只保留元数据与引用。
- 数据库访问经过 Repository / Port 抽象，表结构和 SQL 尽量使用 SQLite、PostgreSQL 都支持的通用能力。
- 第一版不过度做安全设计：对象按明文保存，不做端到端加密；仍保留最基本的服务访问控制入口。

## 服务边界

```text
Mica Desktop / CLI
        │ HTTP
        ▼
Session Service
        ├── 每用户一个 SQLite 文件
        └── 每用户一个对象目录
```

服务端不让客户端直接打开 SQLite。客户端只看到 session API、对象上传/读取 API 和变更 API。

独立 Session Service 的参考实现位于 `apps/session-service`；该实现的进程绑定一个 `USER_ID`，不从请求体选账号。

### 存储选择

- **未配置服务器**：CLI、app-server、TUI 与 Desktop 使用 `$MICA_HOME/session.sqlite3`。列表、恢复和租约以本地数据库为准，不扫描旧会话文件或索引。
- **配置 mica-server**：设置 `serverUrl` 与 `machineName`，不填 token。非空服务器地址选择云模式；设备通过 `POST /v1/machines/register` 登记，名称由服务端保证唯一。这个接口是设备登记，不是认证，只用于可信网络。独立 Session Service 的既有鉴权不因这个插件而改变。
- **不兼容旧存储**：没有旧 JSON 导入、文件同步或双写；服务出错时也不回落本地。云端是唯一事实来源，客户端镜像不作为持久备份。

Desktop 云模式要求 `MICA_CLI_PATH` 指向支持 `sessionStorage: cloud-sql-v1` 的 app-server。

## 数据分层

### SQLite

- session 元数据：标题、cwd、状态、revision（会话树待接入）。
- turns：每一轮模型运行及其生命周期。
- messages / parts：规范化的 provider 历史与内容分片。
- plugin state：每插件一个 JSON 命名空间，不由宿主解释业务字段。
- usage：独立的请求级账本，不随正文压缩删除。
- usage_daily：账本写入时同步维护的账号级日聚合，供统计页读取；原始收据仍是事实来源。
- compaction runs：压缩操作、删除数量、去掉的逻辑载荷字节和前后版本；不是实际释放的磁盘字节。
- leases：session 写入租约。
- change log：多设备刷新所需的变化记录。
- object refs：对象 hash、大小、类型、引用状态。
- app_settings：账号级配置文档（`config`、`prompt-controls`），每行一个 key + revision。

### 配置存储

配置不再是客户端本机的一个 `config.json`：它是账号库里的一份文档，和会话走同一个服务。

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

- 图片、视频帧和其他二进制媒体；
- 超大的工具输出或命令日志；
- 大型 JSON / provider 原始诊断载荷（只有确实需要保留时才写入）；
- 用户上传的附件。

小文本和短工具结果可以直接放 `parts.inline_payload`，避免所有文本都走对象存储。

上传采用“先写对象，再在 SQLite 中提交引用”的顺序。数据库事务失败时留下孤儿对象，由后台 GC 按对象表和文件 mtime 清理；删除引用后再删除对象文件，删除失败由 GC 重试。

## 压缩语义

压缩是云端事务，不保存压缩前正文版本：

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

SQLite 删除后的空闲页可复用，不承诺数据库文件即时缩小或备份同步擦除。对象分片阈值为 UTF-8 64 KiB，图片和附件必须上传原始字节。每次 compact 清理至多 256 个候选，启动时及每 15 分钟维护；无引用的上传满 24 小时后纳入清理。每个账号目录必须只有一个拥有写权限的服务实例。

## 初版 API 方向

- `GET /health`
- `GET /v1/sessions`
- `GET /v1/stats`
- `POST /v1/sessions`
- `GET /v1/sessions/:id`
- `POST /v1/sessions/:id/lease`
- `POST /v1/sessions/:id/turns`
- `POST /v1/sessions/:id/append`
- `POST /v1/sessions/:id/usage`
- `POST /v1/sessions/:id/compact`
- `GET /v1/changes`
- `POST /v1/objects`
- `GET /v1/objects/:hash`
- `GET /v1/settings/:key`
- `PUT /v1/settings/:key`

正文与压缩写入要求有效 `leaseId` 和 `expectedRevision`。`usage` 以收据唯一键去重，对象以内容去重；普通 append 不保证盲重试成功，响应丢失时重读 revision 和实体 ID。不缓存已删除的正文来应答重试。

`GET /v1/stats` 是只读投影：服务端直接在 SQLite 上把 `usage_events` 按会话、本地日、模型和来源聚合，响应中不包含逐条收据。桌面端只负责按时间范围做加法；这样「全部用量」不会变成数百次 HTTP 分页请求。

## PostgreSQL 兼容策略

- 显式 UUID / ULID，不依赖 SQLite rowid。
- 时间使用 UTC Unix milliseconds。
- JSON 先按 TEXT 存储，由应用层校验；高频查询字段单独建列。
- Repository 层封装事务、分页、幂等和 revision 检查。
- 核心业务不依赖触发器、SQLite 隐式行为或特有 JSON 查询。
- 未来可替换数据库 adapter，不让 HTTP/API/domain 直接依赖 `bun:sqlite`。

## 推进顺序

1. 独立服务、SQLite schema、对象存储和 repository 单测。
2. session / turn / append / usage / compact API 与接口测试。
3. change log、对象 GC、备份和服务部署。
4. 在隔离配置下接入一个 Mica 客户端读写云 session。
5. 当前云模式已经替换 CLI / headless / Desktop 的 session controller 持久化边界；后续只需继续补齐插件任务恢复和产品级账号鉴权，不保留云模式双写兼容。

## 云模式运行边界

- 云端 SQL 是唯一事实，客户端进程退出后从云端恢复；本地不创建 session JSON、文件索引、usage ledger 或 turn lock。没有服务器配置时，等价事实由本地 `$MICA_HOME/session.sqlite3` 提供。
- 当前轮次在模型和工具本机执行，完成 checkpoint 后才认为已持久化；网络失败不会偷偷写入本地。
- `usage_event` 与 transcript 分离。主请求、插件、helper、delegation 和压缩 helper 都可以写云端账本，session 压缩或删除不删除账单。
- 工具任务快照仍按插件能力逐步接入；已删除 transcript 不会复制到插件状态。大工具输出、图片和附件只通过 object hash 引用。
- 当前对象存储是服务端明文本地目录；后台维护清理未引用对象，SQL 引用事务与文件回收分开完成。

## 审计结论和切换门槛

- 列表使用元数据投影，不依赖 JSON 字段顺序。provider 历史为单一事实，UI 专有的 notice/时间不能简单从正文猜；切换 UI 前须有回放测试。
- 不写 raw provider usage，不把账单挂在可删除的 part 上。当前仅已实现 session 内请求记账；无会话、插件和子代理的完整归因，以及断网的未知请求状态，是切换 Stats 前的门槛。
- 插件 `state`/`overrides` 以会话、插件和类别作主键，单行 CAS；仅存会话级状态、显式覆盖，不上传设备密钥或整个插件目录。全局文档、任务恢复、fork 和层级关系另行接入。
- 验证新建、恢复、压缩、fork、插件状态和统计流程时，分别覆盖本地与云端；不要把旧存储当作兼容路径。
- PostgreSQL 是下一种实现方向，不是已支持后端。按账号事务与对象引用语义复用，毫秒时间戳用 BIGINT，锁、DDL 与维护由新适配器实现。
