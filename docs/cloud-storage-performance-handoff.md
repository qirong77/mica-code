# Session Service 慢请求交接（2026-12-23）

> **排障记录 · 2026-12-23。** 样本、实验数字和部署状态只代表记录当时，不是当前服务基线。现行部署与运行说明以 [服务手册](../apps/session-service/README.md) 为准。

**先查两条读请求，再查同时变慢的写请求。** 客户端在会话目录、运行中列表、租约和保存上都观测到秒级等待。客户端只能证明一部分时间发生在收到响应头前，不能据此归因于 SQLite。本次没有访问线上服务器、修改服务端或数据库，也没有执行压力测试。

## 后续处理：另一台开发机，12 月 23 日 19:36 截止

下方原始现场与本节分开统计。另一台机器的 13 次秒级请求全部能由 trace 对上网关。09:28 压缩的客户端 4973 ms 中数据库阶段 4911 ms；紧接的租约排队 1616 ms，不能据此断言具体阻塞者。全站 31 次排队 ≥200 ms 的写操作中，28 次与慢 FTS 维护重叠 ≥100 ms。09:58 和 17:41 两次本机秒级租约，网关上游分别只有 7、4 ms，不归因于数据库。

本地修改不改 schema，未上线。隔离 Bun SQLite 内存实验（各 11 次取中位数，不含网络）：

- 5000 行、每行约 16 KiB metadata，每次改一行 revision，清空整页缓存后读取。每次用新 Repository 的 31.00 ms 对比复用按版本校验的关联字段 4.73 ms，完整结果相同。不是服务端首次冷读的提升。
- 对照 `7e2e30bb`，改写 1 条、保留 200 条各约 1 KiB 的消息和一条辅助记录、插入压缩通知。`checkpointSession(..., true)` 从 5.17 ms 到 0.92 ms；删除行 202 → 1，新增索引队列 ID 203 → 2，最终正文与顺序一致。

上线后按 [服务说明](../apps/session-service/README.md) 对齐 `[read]`、`[checkpoint-db]`、`[write]` 和 `[wal]`，检查全量目录首读与重读、压缩删除量、排队长尾及 `[fts] more` 是否持续积压。Thread 分别统计 200/304、传输字节。旧客户端须更新后才会暂停不兼容的设置轮询。不要用本地样本推算线上 P95。

## 原始现场与判读边界

本机时间 UTC+8，12 月 23 日 00:00 至 18:56（不含）。`session-cloud-20261223.jsonl` 共有 24 条 `request-timing`，均达到 1 秒，23 条 200、1 条 304。其中 14 条 `headersMs` 超过总时长的 80%。这里仅记录慢或失败的 HTTP 尝试，不是所有样本，**不能据此算全量慢请求占比或 P95**。同一次业务操作可能多次尝试，并行请求不能相加当作界面等待时间。

| 完成时刻 | 路由 | 总计 / 等头 / 读体 (ms) | 返回字节 | 优先核对 |
| --- | --- | ---: | ---: | --- |
| 17:56:12.060 | GET `v1/sessions` | 6512 / 6439 / 72 | 154512 | 桌面重启后首轮目录；读池冷启动、目录投影、编码及网关 |
| 10:37:56.109 | GET `v1/sessions/running` | 4743 / 4734 / 0 | 50 | 体积很小；同窗 `stats:running-sessions` 4744 ms，不能只优化下载 |
| 10:37:29.200 | GET `v1/sessions/:id/history` | 2129 / 2128 / 0 | 5254 | 区分历史投影和完整详情恢复 |
| 14:05:17.148 | POST `v1/sessions/:id/lease` | 2452 / 2451 / 0 | 285 | 对照下一条的 writer 队列与维护任务 |
| 14:05:17.234 | POST `v1/sessions/:id/checkpoint` | 2815 / 2812 / 1 | 35 | 小 ACK，检查排队、对象暂存、事务与提交 |
| 18:52:59.067 | GET `v1/stats` | 1602 / 1271 / 331 | 593447 | 与下一条对比，不假设查询参数完全一致 |
| 18:53:00.491 | GET `v1/stats` | 1378 / 251 / 1127 | 593447 | 此次主要在读体，查传输、解码与客户端调度 |

时间另含 `prepareMs`，各阶段独立取整。`headersMs` 包含客户端调度、连接、上传、网关、服务端排队与处理等，`bodyMs` 也不等于纯下载时间。`10:37:46`、`10:37:56` 的 Thread 面板执行约 3.8 秒和 4.1 秒（`app-server/request.slow`，`queueMs=0`），只能说明宿主没有排队。Thread 有[独立的请求路径](../plugins/thread/cloudClient.ts)，不能把同秒的 `running` 当作它的请求。

## 接手步骤

1. **提取当次 trace。** 在日志保留期内于客户端执行下面的只读脚本。只在内部按完整 UUID 对账，不复制会话 ID、正文、请求头、配置或原始日志到仓库。历史分片可能因保留策略被删，缺失时在隔离环境重新采集。

   ```sh
   python3 - <<'PY'
   import os, json, pathlib, datetime as dt
   root = pathlib.Path(os.getenv('MICA_LOG_DIR') or pathlib.Path.home()/'Library/Logs/mica')
   tz = dt.timezone(dt.timedelta(hours=8))
   for path in root.glob('session-cloud-20261223*.jsonl'):
       with path.open() as lines:
           for line in lines:
               row = json.loads(line)
               at = dt.datetime.fromtimestamp(row['at']/1000, tz)
               if row.get('event') == 'request-timing' and at.hour * 60 + at.minute < 18*60+56:
                   print(at.isoformat(), row['trace'], row.get('status'), row['elapsedMs'])
   PY
   ```

2. **由有权限的运维同事核对同一个 HTTP 尝试。** [客户端](../packages/mica-session/cloudSession.ts) 每次尝试新建 `X-Mica-Trace`。先确认部署版本、日志时区和代理是否保留该头，再在服务端日志按 `trace=<UUID>` 精确匹配 `[request]`、`[write]`、checkpoint 记录。用 `完成时刻 − elapsedMs` 估算开始，前后留时钟误差窗口。只按时间接近不能串成一条链。没有记录可能是阈值、轮转、版本或代理造成，不能补成 0 ms。

3. **定位阶段，再选改法。** 当前仓库的 [HTTP 日志](../apps/session-service/src/http/server.ts) 在 ≥300 ms 或错误时记录（正常长轮询除外），看 `receiveMs/decodeMs/encodeMs/replyMs` 和输入输出字节。[writer](../apps/session-service/src/storage/write-worker.ts) 在执行加排队 ≥200 ms 时输出，`queueMs` 含 IPC，不等于数据库锁等待。服务端记录与客户端计时互相包含，不做简单相加或相减。

   - 服务端快、客户端等头慢：对照代理总时长、上游连接/首字节、链路和客户端 `mem` 的 CPU、事件循环；检查是否有并发拥堵。
   - 服务端读慢：核对读池等待、SQL 执行、投影与编码。若缺读池阶段计时，先按 trace 补队列和执行时间，使用隔离库的 `EXPLAIN QUERY PLAN` 确认扫描范围，再决定索引或缓存。不要在 HTTP 主线程直接查库。
   - 写慢：把租约和 checkpoint 放在同一时间线，核对 writer 排队、预检、对象暂存、事务、提交以及 WAL/FTS 维护。先证实阻塞再调整，不绕过单写者、租约、revision/CAS 或冲突返回。
   - Thread：按服务端 `/v1/threads` 日志另查列表大小和读取次数；若不能匹配，建议为插件客户端接入同一套分段计时和 trace，路由固定模板，不记文档名或内容。

## 验收与交付

- 以[服务说明](../apps/session-service/README.md)和[存储架构](./cloud-session-architecture.md)为准。独立 `DATA_ROOT`、端口与合成数据，固定数据量、并发、客户端及服务端版本，分别重放冷启动、热目录、统计页、租约与 checkpoint 并发。不得对线上库做压测、建索引或写测试数据。
- 用全量计时收集每组请求数、P50/P95、最大值、≥1 秒比例、错误率和响应大小；样本少时列原始值，不推断尾部分位。比较改动前后相同负载，列出至少一条典型慢请求的各阶段证据和缺失项。确认目录顺序、正文与账单、租约冲突、版本校验、幂等 ACK 及缓存失效未回归。
- 交回结论：瓶颈在哪一层、哪些只是猜测、可复现步骤、前后数据、测试结果与回滚办法。若涉及 schema 或既有数据重写，另行评审备份、恢复和上线方案；本文不授权部署。
