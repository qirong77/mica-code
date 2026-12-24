# Mica Session Service

独立的云 session HTTP 服务。它只依赖 `src/application/ports.ts` 定义的持久化接口，SQLite 和明文对象目录由 `src/storage/` 提供；不会调用 provider，也不依赖客户端的本地会话实现。

Mica 客户端使用 `X-Mica-Wire: 2`：明文先用 brotli（q5，文本模式）压缩，再用固定字符串 `MICA` 做 XOR 遮掩，结果整体作为 HTTP body（用 `x-mica-wire-encoding: br` 标记是否压缩，不走 HTTP Content-Encoding）；服务端先还原 XOR 再解压，写入 SQLite 和对象目录前恢复为明文。顺序是「先压后遮」：旧版的「先 XOR 再压缩」会让 4 字节循环的 XOR 把重复文本错位，同一份 2.07MB 会话详情：brotli 直压 367KB，gzip 直压 485KB，旧顺序 807KB。这个机制只用于避免传输内容被直接读懂，不是密码学加密，也不替代 HTTPS。**只支持 v2**：带其他 `X-Mica-Wire` 头的请求一律 422 `unsupported_wire_version`，不保留旧版兼容；未带该头的请求仍按明文 HTTP 处理，只保留给健康检查和独立运维客户端使用。

## 本地启动

在仓库根目录运行：

```bash
DATA_ROOT="$PWD/temp/session-data" \
HOST=127.0.0.1 PORT=8787 USER_ID=demo-user \
bun run apps/session-service/src/main.ts
```

服务默认只监听回环地址。`DATA_ROOT` 下每个用户有独立的 `users/<USER_ID>/session.sqlite3` 和对象目录。开发默认用户是 `demo-user`。

可配置环境变量：

| 变量                            | 默认值      | 说明                                                                                                                                                                                                                       |
| ------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATA_ROOT`                     | `./data`    | 服务数据根目录                                                                                                                                                                                                             |
| `HOST`                          | `127.0.0.1` | 监听地址                                                                                                                                                                                                                   |
| `PORT`                          | `8787`      | 监听端口                                                                                                                                                                                                                   |
| `USER_ID`                       | `demo-user` | 当前进程服务的用户                                                                                                                                                                                                         |
| `MICA_SESSION_SERVICE_TOKEN`    | 空          | 非空时要求 `Authorization: Bearer ...` 或 `x-session-service-token`                                                                                                                                                        |
| `MAX_BODY_BYTES`                | 2097152     | JSON 请求上限                                                                                                                                                                                                              |
| `OBJECT_MAX_BODY_BYTES`         | 67108864    | 对象上传上限                                                                                                                                                                                                               |
| `MICA_SESSION_READ_WORKERS`     | min(CPU,2)  | 通用只读 SQLite 查询使用的独立 Bun 进程数（全量 sync 列表、统计、搜索、整份历史）；另固定多一个轻量读进程跑 `/v1/sessions/running`、meta、设置等毫秒级查询，避免被重查询堵在后面。HTTP 主进程不执行列表/统计/搜索/历史查询 |
| `MICA_SESSION_READ_TIMEOUT_MS`  | 20000       | 单个读查询超时；超时会杀掉并重建该读进程                                                                                                                                                                                   |
| `MICA_SESSION_WRITE_TIMEOUT_MS` | 60000       | 单次写操作超时；writer 卡死时让 systemd 重启整个服务                                                                                                                                                                       |

服务 token 是最小访问控制，不是复杂认证方案；不会写入日志。生产部署应由反向代理、TLS 和正式身份系统提供额外保护。

## API 示例

```bash
base=http://127.0.0.1:8787

curl "$base/health"
curl -X POST "$base/v1/sessions" \
  -H 'content-type: application/json' \
  -d '{"id":"session-1","title":"Demo","cwd":"/tmp/demo","operationId":"create-1"}'
curl "$base/v1/sessions"
curl "$base/v1/sessions/session-1"

# Selected session × local-day aggregates plus full-history one-row-per-day activity.
curl "$base/v1/stats?from=2026-12-01&to=2026-12-07"

# expectedRevision / operationId 可放 JSON，也可放对应请求头；内容写入需要先持有 lease
lease=$(curl -sS -X POST "$base/v1/sessions/session-1/lease" \
  -H 'content-type: application/json' -d '{"ownerId":"demo-client"}' | jq -r '.data.id')

# One atomic checkpoint: keep the prefix, replace/append the suffix, and commit
# metadata, usage receipts, plugin values, and an optional turn in one revision.
curl -X POST "$base/v1/sessions/session-1/checkpoint" \
  -H 'content-type: application/json' \
  -d '{"leaseId":"'"$lease"'","expectedRevision":0,"idempotencyKey":"cp-1","keepMessages":0,"messages":[{"role":"user","parts":[{"partType":"text","inlinePayload":"hello"}]}],"metadata":{"codecVersion":1},"usage":[{"idempotencyKey":"request-1","totalTokens":12}],"plugins":{"state":{"notes":{"open":true}},"overrides":{"settings":{"compact":true}}}}'

# Cloud clients that already hold the full snapshot can request a small ACK.
# The transaction is unchanged; only the response omits the detail projection.
curl -X POST "$base/v1/sessions/session-1/checkpoint?ack=revision" \
  -H 'content-type: application/json' \
  -d '{"leaseId":"'"$lease"'","expectedRevision":1,"keepMessages":1,"messages":[]}'

curl -X POST "$base/v1/sessions/session-1/append" \
  -H 'content-type: application/json' \
  -H 'x-expected-revision: 0' -H 'x-operation-id: append-1' \
  -d '{"leaseId":"'"$lease"'","expectedRevision":0,"message":{"id":"m1","role":"tool","compressible":true}}'
# 同一消息的正文作为 part 写入；每个 append 只提交一次变更。
curl -X POST "$base/v1/sessions/session-1/append" \
  -H 'content-type: application/json' \
  -d '{"leaseId":"'"$lease"'","messageId":"m1","expectedRevision":1,"part":{"partType":"text","inlinePayload":"hello"}}'
curl -X POST "$base/v1/sessions/session-1/usage" \
  -H 'content-type: application/json' \
  -d '{"idempotencyKey":"usage-1","totalTokens":12}'
curl -X POST "$base/v1/sessions/session-1/compact" \
  -H 'content-type: application/json' \
  -d '{"leaseId":"'"$lease"'","expectedRevision":2,"messageIds":["m1"]}'

hash=$(curl -sS -X POST "$base/v1/objects" \
  -H 'content-type: text/plain' --data-binary @./example.txt | jq -r '.data.hash')
# 这是暂存上传；把 hash 作为某条 part 的 objectHash 提交后，GET 才能读到。
# 未引用的上传不会变成会话历史。
curl "$base/v1/changes?limit=100"
```

## 配置文档（app_settings）

配置不是客户端本机的一个文件，而是账号库里的一份文档：`app_settings(key, value_json, revision, updated_at)`。
`config` 与 `prompt-controls` 各占一行，各自带 revision；客户端自己的账号级文档（项目分组 `projects`、内置会话标签 `session-tags`）也走同一张表、同一套接口，服务端同样不解释其内容。

```bash
# 还没有写过时返回 revision 0 / value null
curl "$base/v1/settings/config"

# 写入要带 expectedRevision（CAS）；不匹配返回 409 revision_conflict
curl -X PUT "$base/v1/settings/config" \
  -H 'content-type: application/json' \
  -d '{"value":{"providers":[],"defaultModel":null},"expectedRevision":0}'
```

key 形如 `^[a-z][a-z0-9-]{0,63}$`；单份文档序列化后上限 2 MB；每次成功写入都会追加一条
`change_log`（`entity_type='settings'`），其他设备据此刷新。服务端只负责存与版本控制，
不解释配置内容——字段语义在 `packages/mica-config`。

## Thread 文档（threads）

Thread 是账号级的可复用任务上下文（Thread 插件用）：每份文档存在 `threads(id, document_json, revision, updated_at)`，
`document` 形如 `{ "version": 1, "files": { "thread.md": "...", "meta.json": "...", "records/....md": "..." } }`——
与本地 `$MICA_HOME/threads/<id>/` 目录同形的一组文本文件，服务端只存与版本控制，不解释内容。

`GET /v1/threads` 用同一份列表响应生成 ETag（含完整内容摘要和 wire 表示）。`If-None-Match` 命中返回无正文的 304，不压缩也不传输正文；仍需读取当前列表并序列化，不能只用 revision 或时间戳判定删除后重建的文档。客户端按服务地址和身份隔离内存快照，写入成功立即失效。

```bash
# 列出全部 thread（新的在前；每份带 document）
curl "$base/v1/threads"

# 读一份（不存在 404）
curl "$base/v1/threads/cloud-data-perf"

# 新建或整体替换（CAS：expectedRevision 不匹配返回 409 revision_conflict，details.revision 是当前版本）
curl -X PUT "$base/v1/threads/cloud-data-perf" \
  -H 'content-type: application/json' \
  -d '{"expectedRevision":0,"document":{"version":1,"files":{"thread.md":"# 示例\n","meta.json":"{}"}}}'

# 删除（可带 ?expectedRevision=N）
curl -X DELETE "$base/v1/threads/cloud-data-perf?expectedRevision=1"
```

id 形如 `^[a-z0-9][a-z0-9._-]{0,63}$`（不含 `..`）；`files` 的键是相对路径（不能以 `/` 开头或含 `..` 段）；
单份文档序列化后上限 2 MB；每次成功写入追加 `change_log`（`entity_type='thread'`）。schema v16 只新增
这张表，回滚保留空表并恢复 v15 迁移标记。

成功响应使用 `{ "ok": true, "data": ... }`；错误响应使用 `{ "ok": false, "error": { "code", "message", "details" } }`。常见状态码是 404（不存在）、409（revision / lease 冲突）、422（请求无效或超限）和 500（服务内部错误）。`/health` 不需要 token，便于负载均衡器探活。

`operationId` 由 HTTP 传给 application port。checkpoint 使用可选的 `idempotencyKey` 记录一次性回执；重复请求必须带有效 lease（`release: true` 的那次例外：租约已随提交删掉，重放只核对收据哈希并返回原 revision），不新增 change log。客户端两次 checkpoint ACK 都丢失时，会调用 `GET /v1/sessions/:id/checkpoint-receipt?idempotencyKey=...` 复核收据，不会把已 COMMIT 的写误判为失败。`GET /v1/sessions/:id/diagnostics` 只读返回 revision、lease 类型/过期时间、最近 10 条 turn、change cursor 和最近 checkpoint receipt，不返回会话正文，供客户端/运维区分 lease orphan、旧读、ACK 丢失和真实写失败。usage 按自身 `idempotencyKey` 去重，即使其 `turnId` 尚未创建也会保留为账本关联。checkpoint 的 `keepMessages` 是保留的消息前缀数量，`messages` 是完整替换/追加 suffix；旧前缀不可删除，替换的 suffix 会在同一事务内回收 object refs。插件 PUT 使用独立版本 CAS，同时推进 session revision，避免 checkpoint 的裸插件快照覆盖外部并发更新。对象按内容 hash 去重。不要假定所有写操作都支持跨重启重放：内容写入请带上 `expectedRevision`，冲突后先 GET 最新状态。

## 增量保存与请求计时（本地已实现，未部署）

`POST /v1/sessions/:id/lease` 成功取租时的 `sparseCheckpoint: true` 表示服务端支持以下 checkpoint 扩展。未声明能力时，客户端继续按前缀与后缀提交准确的快照。

- `toolResultUpdates` 是按零基消息位置递增的数组，每项包含 `index`、`toolCallId`、`parts`。位置按含 notice 和辅助行的存档顺序计算，必须落在 `keepMessages` 内。服务端在同一事务内验证角色与工具调用 ID、替换分片、回收引用，并保留原消息和轮次。普通历史截短也可使用这条路径。
- `keepTurnTimings: true`：`metadata` 里刻意没带 `turnTimings` 时保留库里原值（同一条 `UPDATE` 里用 `json_set`/`json_extract` 合并，不把整行 metadata 读进 JS）。`release: true`：在同一个 checkpoint 事务里删掉 `leaseId`，客户端无需再发一次 release；它的幂等重放只核对收据、不要求租约。
- `POST /v1/sessions/:id/lease` 支持 `warm: true`：owner 以 `warm:` 前缀落库的休眠预热租约（客户端预热用），真正的 writer 可直接接管（换新 token）；租约持有人第一次 checkpoint 成功或续租时自动去掉前缀升级为普通租约。
- 同一接口支持 `idle: true`：owner 以 `idle:` 前缀落库的**安静租约**，给轮次之外的维护写入用（迟到的 notice 落盘、记账、UI 动作后的保存、改名等）。它和正式租约一样排他（别人不能接管），但 checkpoint 与续租都不会摘掉前缀，列表行、`/v1/sessions/running` 与增量 `runningIds` 的 running / awaiting 投影都不算它——回答结束之后的维护写入不能重新点亮侧栏的运行灯。`warm` 与 `idle` 不能同时给。
- `compaction` 取 `clear`、`strong` 或 `model`。手动压缩把精确结果、通知、显示用量和插件状态随 checkpoint 一次提交，按实际移除的行和分片写 `compaction_runs`。重复回执不会重复计数，压缩遇到版本冲突直接拒绝。独立 `/compact` 接口仍支持原地清理工具结果，占位分片为 `tool_result`。
- 一次 HTTP 尝试使用一个随机 `X-Mica-Trace` UUID。客户端的 `session-cloud/request-timing` 记录超过一秒、传输失败或 HTTP 错误的尝试，包含准备、等待响应头与读取响应阶段。服务端慢请求日志记录收包、解码、编码、回包和字节数。`[write]` 的 `queueMs` 含 IPC 传输和排队，checkpoint 日志另列校验与哈希、预检、对象暂存、数据库阶段及变更条数。缺阶段不补算。正常 GET 长轮询在 30 秒内不报慢。

- `[read]` 在读池请求达到 200 ms 时按 `trace` 记录总耗时、`lane`、`poolMs`（等待读进程空位）、`queueMs`（发送至 worker 开始执行，包含 IPC）和 `executionMs`（读方法，含查询及投影）。总耗时还包含结果序列化、返回 IPC 与解析。不要将这些时间再与 HTTP 总时间相加。
- `[checkpoint-db]` 在非重放写事务达到 200 ms 时记录 `checkMs`（含开始事务）、`compareMs`、`toolsMs`、`refsMs`（含删除量统计）、`deleteMs`、`insertMs`、`finalizeMs`（元数据、账本、回执等）、`commitMs`（含缓存失效），以及 `deleted` 和 `keptTail` 行数。`[wal] passive` 标出耗时至少 200 ms 的被动折回。

## 机器登记

`POST /v1/machines/register` 接收 `{ "machineId": "...", "machineName": "...", "previousIds": ["..."] }`，返回登记后的
`{ "machineId", "machineName", "previousIds" }`。`previousIds` 是该物理机器用过的旧身份；
会话列表用它把旧 `originMachineId` 解析到当前机器名。服务端按 NFKC、去首尾空白并小写后的名称建立 SQLite 唯一索引；同一
`machineId` 重复登记是幂等的，重命名冲突返回 `409 machine_name_conflict`，且不会改掉旧名称。
该接口沿用服务现有的 Bearer 准入控制（若服务配置了 token），不会新增认证方式或移除现有控制。

生命周期接口还包括 `PATCH/DELETE /v1/sessions/:id`、`POST /v1/sessions/:id/fork`、`GET/POST /v1/usage`。删除是 tombstone：正文和对象引用回收，但 usage 账单保留；fork 只复制当前仍存在的内容与插件状态，不复制账单。`PATCH` 可改 `title` / `cwd` / `parentSessionId` / `titleSource`（`derived` / `auto` / `manual`），`titleSource` 写进会话 metadata；手动改名要一起带上 `titleSource: "manual"`，否则重载后插件仍会把它当自动标题覆盖。

`GET /v1/stats?from=YYYY-MM-DD&to=YYYY-MM-DD` 在服务端完成用量聚合：`sessions` 只含所选区间的会话 × 本地日明细，`activity` 是完整历史每日一行的会话数、请求、轮次和 token 汇总，供日历与连续活跃天数使用。省略日期参数时返回全部明细；非法日期或反向区间返回 422。桌面端不再为默认的 7 天视图下载全部会话历史，服务端按区间做 10 秒短缓存，并合并在途的相同请求。SQL 侧只在有 usage 的会话列表上做一次 `IN` 子查询并读一次会话 metadata 的 `model` / `providerId` / `turnState`；逐条 `usage_daily` 行不再 `json_extract(sessions.metadata_json)`（线上单行可达 1MB，按行解析会把 stats 拖到秒级），也不在 SQL 里排序，模型回退与时间范围由 JS 聚合处理。

`GET /v1/sessions` 的行里带 `running: true` 当且仅当该会话此刻还有**未过期的租约**（有进程正在写它）。侧栏据此给那一行点亮呼吸灯：快照里的 `turnState` 在宿主崩溃后会一直停在 `running`，拿它画灯就是让一条已经没人在写的会话永远闪下去，所以只认租约；租约过期或显式释放后这一行不再有该字段。它也覆盖跑在其他进程里的会话——派发出去的派生会话（子代理）不在桌面宿主里执行，客户端收不到它的轮次事件。

侧栏在发现有运行中的会话后，会改用 `GET /v1/sessions/running` 高频读取轻量租约索引，响应为 `{ "sessionIds": [...] }`；它只用于更新已加载列表里的运行灯，不重复传输整份会话目录。

`GET /v1/sessions?limit=5000&sync=1` 在同一读事务中返回目录及其 `version`。下次带 `since=<version>`，`delta: true` 时 `sessions` 只含变化行，`removed` 为删除 ID，`runningIds` 为当前租约全集，客户端须验证 `baseVersion`。变更超过 512 条、机器清单改变、游标断档或无效时自动回完整页。达到 5000 条仍走原分页，不对不完整目录建立增量基线。

`GET /v1/sessions/:id/history?meta=1` 在历史版本一致时附带 `serviceMeta`，该视图的 ETag 还包括用量条数。命中 `If-None-Match` 时服务端仍会做一次同一 SQLite 读事务的 revision 校验，不会只凭先前的 meta 读直接返回 304；并发写入导致版本错位时不附带元信息或 ETag，客户端另读元信息。

列表、模型统计、会话 meta/history/detail、搜索和 usage 分页由独立只读进程执行；checkpoint、租约、插件数据、设置和机器登记由唯一的 writer 进程执行。HTTP 主进程本身不打开 SQLite，因此一个大 checkpoint 不会阻塞健康检查、历史读取或列表响应。主进程在 writer 成功后向所有读进程发送缓存失效，不会让不同连接复用旧列表或旧短词搜索结果。读进程意外退出时会自动重启；writer 异常由 systemd 重启服务。

每个读进程最多保留 4 个在途请求，超出后由主进程排队，避免高并发 history/list 响应同时堆在内存里。worker 超时或 stdin 关闭时会先同步隔离 slot，再杀进程/重启；读缓存失效是 best-effort，不会把已经 COMMIT 的 writer 操作反向变成 HTTP 失败。主进程按 session revision 复用最多 4 份、总计最多 64 MiB 的 history 投影；相同历史的并发读取合并成一次存储读取。`GET /v1/sessions/:id/history` 返回基于 revision 和 `updatedAt` 的 ETag，客户端用 `If-None-Match` 复验时先做同一 revision 校验后才返回 `304`，不会再读取或传输整份正文。writer 进程每 500ms 尝试一次 `wal_checkpoint(PASSIVE)`；持续读流量让 WAL 超过 32 MiB 时再执行 `wal_checkpoint(TRUNCATE)`，但这次强制截断只在临时压到 25ms 的 `busy_timeout` 下尝试（调用方可通过 `checkpointWal(mode, { busyTimeoutMs })` 指定），有读快照挡着就立刻返回 busy，按 1s 起、上限 10s 的指数退避重试，不再把唯一 writer 压在读锁上等满 15 秒。读快照释放后的下一次维护就会把 WAL 压回 `journal_size_limit` 的 32 MiB 上限；等待期间 WAL 可能暂时超过 32 MiB，这是读快照本身需要保留的帧，不会因为强制截断而丢失。

`GET /v1/sessions/search?q=` 按正文搜会话：3 个字符以上走 `parts_fts` 的 trigram 索引，1–2 个字符没有索引可用，改成从最近更新的会话往回分片扫（每片读 120 行正文、跑满 40ms 就让出事件循环、总预算 2 秒）。短词扫到预算用完就返回已找到的部分，响应里 `partial: true` 表示**更早的会话没扫到、结果可能不全**；`truncated: true` 仍然只表示「命中比返回的多」。这条路径的存在意义是绝不让一次短词搜索把单进程的事件循环占满 40 秒——线上那次的客户端超时就是这么来的。

每个读进程最多保留 5000 条目录关联字段（父会话、来源机器、分叉来源）。大页重读在同一读快照下按会话 ID 和内容 revision 验证这些字段，仅对未命中的行重新提取大 JSON。排序、标题和机器别名不从这份缓存取；进程首次完整读取仍要提取元数据。

全文索引由 writer 每 150 毫秒检查一次。写请求排队或刚结束时优先处理写入，持续繁忙时每约 2 秒仍尝试一条。短暂空闲时每批最多 4 条，空闲超过 500 毫秒时最多 16 条。上批耗时达到 100 毫秒时，从结束算起让出等长时间（最多 1 秒），再用单条试探；`[fts]` 的 `more` 标识是否仍有积压。按行检查 10、20、35 毫秒的软预算，无法抢占单条 SQLite 操作或 COMMIT。单条索引最多 8K 字符，保留头尾。索引延迟取决于写入量和积压，未处理的任务保留在 `parts_fts_queue` 中。

压缩新附加的 `notice/ui`（`variant: compact`）不再截断未变后缀的比对：确认前一行与旧记录完全相同、通知之后只有匹配的 `session` 辅助行时，原地保留后缀并在同一事务内插入通知。仅辅助行按倒序为通知腾出一个 seq，不改其 ID、分片或引用。中段空间不足仍按原规则重写。

checkpoint 写入前的比对也覆盖尾部：除了把客户端重发的 `messages` 与已有历史按前缀对齐外，还会从末尾反向比对，把完全相同的后缀留在原地——不删除、不重插，也不产生 `parts_fts_queue` 任务或 object ref 变更，只重写真正变了的中段（例如客户端整段重发但只改了历史中间一条）。新中段需要的 seq 空位超过 `boundary` 与后缀第一条之间实际空位时（新中段比老中段长），退回原来的整段重写尾部，不在事务里搬后缀的 seq。`compaction_runs.deleted_messages` 记录真正被删除的消息数，不含原地保留的后缀。

checkpoint 的写入成本也压到最低：`checkCheckpoint` 只查 `content_revision`，不再把整行 `metadata_json`（线上单行最大约 1MB）读出来解析；metadata、标题/目录、`content_revision` 与 `updated_at` 合成一条 `UPDATE ... RETURNING`，不再对同一行反复重写 2–3 次（`origin_machine_id` 列已由迁移从 metadata 回填，直接复用）。幂等回执的 request hash 直接取 `JSON.stringify(input)` 的 SHA-256：重试必须发送与首次相同的序列化请求体（同一客户端重试本来就是同一份 body），不再为键排序重建整棵对象树。带 `compaction` 的 checkpoint 结束后会立刻做一轮有上限（16 个）的 retired 对象回收，`/compact` 同；剩下的和历史遗留交给每 15 分钟一次的维护。超过 64KB 的内联文本转对象存储时不再多做一次 `Buffer.byteLength` 整段扫描与 `Buffer.from` 复制。wire 响应混淆按 32 位字做 XOR（与逐字节结果一致）。

## 验证

```bash
bun test apps/session-service
bunx vitest run apps/session-service/src/http/server.test.ts
bunx tsc --ignoreConfig --noEmit --strict --target ESNext --module ESNext --moduleResolution bundler \
  --types node,bun --skipLibCheck apps/session-service/src/main.ts \
  apps/session-service/src/application/*.ts apps/session-service/src/config.ts

# 并发写、读和租约竞争
bun run test:session-stress

# 大数据矩阵和 60 秒混合负载（默认先清理临时库）
bun run test:session-bigdata

# SIGKILL 后从 WAL 恢复、租约过期后重连和新 checkpoint
bun run test:session-recovery

# 快速/强力压缩后立即刷新、续写和切换模型
bun run test:session-compaction

# 可配置并发/时长的 soak；结束前还会校验 revision、messageCount 和正文尾部
STRESS_DURATION_MS=600000 STRESS_CONCURRENCY=64 STRESS_IDLE_MS=60000 \
  bun run test:session-soak

# 统一 loadlab：同一份 seeded workload 先跑内存 mock，再跑真实临时 SQLite + read/write workers
bun run test:session-loadlab -- --profile=smoke --backend=both

# 深度矩阵：大历史、混合读写、租约/CAS 竞争、幂等风暴、ACK 丢失后 receipt 对账、SIGKILL 恢复
bun run test:session-loadlab -- --profile=deep --backend=real --seed=42 \
  --report-dir=/tmp/mica-loadlab-reports
```

`loadlab.ts` 不使用生产 `DATA_ROOT`：real backend 每次启动都会创建临时测试数据库，启动真实 Session Service
及其 SQLite read/write worker；mock backend 在相同 HTTP 契约上运行一个确定性的内存服务，用来快速验证协议和故障注入。
每个 profile 都会输出每个 operation 的 count、状态码、success rate、p50/p90/p95/p99/max，以及以下 invariant：

- 同一 session 的 lease 只能有一个胜者；同一 `expectedRevision` 的不同 checkpoint 只能有一个 CAS 胜者；相同
  `idempotencyKey` 的并发重放必须得到同一个 revision；
- meta、history projection、diagnostics 的 revision 必须一致；history 只与 user/assistant 可见投影比较，完整
  `messageCount` 另与测试 oracle 比较，避免把 toolResult 过滤误报为丢数据；
- checkpoint 两次响应都被模拟丢弃时，`CloudSessionClient` 必须通过 durable checkpoint receipt 收敛；
- real backend 的 extended surface 还会压测 machine register/list、turn、append、usage/账单分页、plugin
  CAS、对象上传/引用/读取、FTS search、session sync full/delta、PATCH/fork 和 thread PUT/GET/DELETE，避免只
  对 checkpoint 主路径做“深度”而漏掉同一 writer/read worker 体系里的其他入口；
- real backend 在 `SIGKILL` 后重启，必须读回相同 revision/历史，并在短 lease 到期后重新 acquire；服务退出后还会
  重新打开临时 SQLite，检查数据库内 session 数、revision 和消息数；
- 失败报告落在 `--report-dir`，包含 seed、配置、场景、延迟分位数、状态码、故障和 invariant violation，便于
  用同一 seed 重放。默认测试库在报告完成后删除；调试时加 `--keep-data=1` 保留它。

## 发布与回滚

生产发布统一使用：

```bash
bun run deploy:session-service
```

这个命令先在本地执行类型检查和 Session Service 测试，再把独立 release
上传到 `/opt/mica-session-service/releases/<release-id>`。远端由独立的
systemd 一次性任务协调发布，因此 SSH 短暂断开不会把发布做到一半。
关键路径只有精确停止 `mica-session-service.service`、原子切换 `current`
symlink、启动和健康检查；不会使用 `pkill -f`，也不会按命令行模糊匹配进程。

新版本启动、版本健康检查或只读机器列表检查失败时，协调器尝试恢复上一份 release 并复查健康。
如果 schema 已变化，只在[协调器](../../scripts/session-service-deploy-remote.sh)支持的回滚路径上先执行反向迁移；
回滚不是数据库备份恢复，失败时必须检查状态与日志。每个发布的结果写入
`/opt/mica-session-service/deployments/<release-id>.json`，服务日志位于同目录的
`logs/`。`--skip-tests` 只用于已验证过的重新发布，不应作为日常默认路径。

## 数据库备份

生产库只保留一份完整快照：

```text
/var/backups/mica-session-service-current.sqlite3
```

`scripts/session-service-backup.sh` 通过 `VACUUM INTO` 读取在线一致性快照，
先写 `.next`，校验快照可读且 schema 与源库一致后才原子替换正式快照。成功后它会删除
`/var/backups` 下其他 `mica-*` 历史副本；失败时不会破坏上一份可用快照。
脚本有全局锁和“源库大小 + 512MB”的磁盘空间下限。

发布脚本不会安装备份单元。首次启用时，在服务器上从仓库（或随发布保存的
`scripts/` 目录）安装同名脚本与 systemd 单元（示例路径与单元一致）：

```bash
sudo install -m 755 scripts/session-service-backup.sh /usr/local/sbin/mica-session-backup
sudo install -m 644 scripts/mica-session-backup.service scripts/mica-session-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mica-session-backup.timer
```

生产用 `mica-session-backup.timer` 每周轮换一次。不要再手工创建带时间戳的
第二份数据库副本；需要立即刷新时执行：

```bash
sudo systemctl start mica-session-backup.service
```
