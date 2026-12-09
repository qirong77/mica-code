# 云端会话并发压测：从“请求没报错”到真正能用的延迟

> 本文是 [mica-code](https://github.com/qirong77/mica-code) 系列文章之一。mica-code 从 CLI 与终端交互起步，现已扩展到桌面端、插件和本地/云端统一会话协议。

云端会话服务最容易被“请求成功率”骗过去。

压测脚本不断发请求，所有响应都是 `200`，看起来系统很健康。但用户真正感受到的是另一组数字：点开历史要等多久，快速压缩后继续输入会不会卡，模型回复期间后台写 checkpoint 会不会拖住租约，持续读写一小时后服务是否开始变慢。

这篇记录一次针对 Mica Session Service 的系统性并发测试。测试过程中找到的不是一个孤立 bug，而是一条完整的拥塞链：读响应无上限堆积、历史正文反复传输、checkpoint 重复扫描、读请求饿死 WAL checkpoint、压缩逐条操作 SQLite。

---

## 一、先定义“慢”与“可用”

只看平均值没有意义。一次请求卡住 30 秒，被几万次 2 ms 请求一平均，看起来仍然很快。因此压测至少同时记录：

- 成功率和状态码分布；
- 端到端延迟的 p50、p90、p95、p99、max；
- 超过 100 ms、500 ms、1 s、2 s、5 s 的请求数量和占比；
- 不同接口各自的延迟，而不是只看总平均；
- 读写混合时的尾延迟；
- WAL、进程 RSS 和停压后的回收情况；
- 最终数据是否真的写对，而不只是响应成功。

还有一个容易误判的地方：机器中继的 `/relay/commands` 是长轮询，25 秒返回是协议设计，不是慢请求。生产日志分析必须先把这类语义上的长请求排除，否则它们会淹没真正的服务端瓶颈。

---

## 二、测试矩阵

压测全部使用临时数据库和真实 HTTP 服务进程，不 mock SQLite。

### 1. 5 分钟、64 路混合读写 soak

每轮随机混入：

- 小 checkpoint；
- 带约 70 KB 消息的大 checkpoint；
- session list；
- session meta；
- history；
- settings；
- machines。

结束后逐个校验所有会话的 revision、messageCount，并抽样读取完整 history 校验正文尾部。

### 2. 大数据矩阵

- 213 个会话；
- 约 80 MB 会话正文；
- 单会话 5000 条历史；
- 1000 条增量写与全量重写；
- 12 路并发全量重写；
- 5000 条压缩；
- 300 个条件 history 请求；
- 20 个相同幂等 checkpoint；
- 8 路同会话 revision 竞争；
- 60 秒大数据读写混合。

### 3. 用户操作链路

单独测试以下真实操作：

- 会话结束后立即快速压缩，然后继续对话；
- 对话停在半途时做强压缩，然后继续；
- 压缩后立即刷新 history；
- 压缩后切换模型并写第一条 checkpoint。

### 4. 崩溃恢复

写入 24 个会话后直接 `SIGKILL` 服务进程，再重新启动，验证：

- WAL 能恢复；
- 会话数量和正文完整；
- 过期租约可以重新获取；
- 恢复后可以继续 checkpoint。

---

## 三、第一个问题：读响应会把内存堆起来

最初的读 worker 池没有明确在途上限。高并发 history/list 请求到来时，主进程会把大量完整响应同时塞给读 worker，再等待它们逐个返回 JSON。

结果是请求虽然最终都成功，但内存出现很大的瞬时峰值，读进程也可能因为序列化大对象而拖慢其他请求。

修复方式是给每个读 worker 最多 4 个在途请求；达到上限后，主进程进入显式等待队列，而不是继续无限缓冲。worker 完成一个请求后再唤醒等待者。

这里没有简单地把并发压低，因为那会牺牲吞吐。真正改变的是：

```text
无限制提交
  → 主进程先缓存所有大响应
  → 读 worker 再慢慢处理

有界提交
  → 读 worker 保持忙碌
  → 多余的请求留在轻量等待队列
```

压测中的读进程内存从持续失控，变成“有阶段峰值、空闲后回落”。

---

## 四、第二个问题：history 每次都传完整正文

桌面端第一次打开会话必须拿完整 history，但重复读取同一 revision 时没有理由再传一次几十 MB 正文。

服务端现在根据 `revision + updatedAt` 生成 ETag：

```http
ETag: "history-session-id-42-1730000000"
Cache-Control: private, no-cache
```

客户端下次请求带：

```http
If-None-Match: "history-session-id-42-1730000000"
```

如果内容没变，服务端直接返回 `304`，不读正文、不序列化、不压缩、不传输。

客户端也保留了最近 4 份、最多 64 MiB 的 history 原始响应。收到 `304` 时复用本地正文；同一个会话的并发 history 请求会合并。

大数据测试里，5000 条 history：

```text
首次完整读取 p99     304 ms
条件刷新 304 p99       5 ms
```

50 倍的尾部差距不是协议微调，而是“是否还搬运正文”的区别。

---

## 五、第三个问题：增量 checkpoint 在扫旧历史

checkpoint 的语义是：

```text
保留前 keepMessages 条
只替换或追加后面的 suffix
```

但旧实现为了确认 suffix 哪些内容没变，会从会话开头读取候选消息。会话越长，明明只追加一条消息，也要扫描越来越大的旧前缀。

修复后只读取：

```text
keepMessages 之后、最多 messages.length 条候选 suffix
```

然后再用 offset 找保留边界。

大数据矩阵中，1000 条增量写 p99 降到 17 ms。生产日志里一些原本需要 3–9 秒的 checkpoint，本质上就是旧客户端或旧服务组合仍触发了大范围重写；修复重点是保持 checkpoint 语义，同时让增量真的增量。

---

## 六、第四个问题：持续读流量会“饿死” WAL checkpoint

SQLite 的 WAL 会自动 checkpoint，但当两个只读进程持续有查询时，被动 checkpoint 可能反复遇到活跃读快照。WAL 文件会阶段膨胀。

压测曾观察到 136–161 MB 的 WAL 峰值。请求仍然成功，但这会带来磁盘 I/O、恢复时间和内存压力。

最终策略分成两级：

1. writer 每 500 ms 做一次 `PRAGMA wal_checkpoint(PASSIVE)`；
2. 如果 WAL 仍超过 32 MiB，执行 `PRAGMA wal_checkpoint(TRUNCATE)`。

被动检查不阻塞读请求；高水位截断只在确实积压时发生，并记录耗时或 busy 状态。

最终 5 分钟、64 路压测中，WAL 峰值约 62 MB，停压后回落到约 25 MB，没有再无限增长。

---

## 七、第五个问题：快速压缩实现成了 N+1 SQL

快速压缩需要把每个 tool result 替换为占位文本。旧实现会逐条消息执行：

```text
更新 object refs
删除旧 parts
插入占位 part
```

一个正常编码轮次可能有几十个工具结果，于是几十次循环、上百条 SQL 全部握在唯一 writer 事务里。后面的 checkpoint 和 lease 只能排队。

修复后改成固定数量的集合 SQL：

```sql
UPDATE object_refs ... WHERE part_id IN (target_parts);
DELETE FROM parts ... WHERE id IN (target_parts);

INSERT INTO parts (...)
SELECT lower(hex(randomblob(16))), m.id, 0, 'text', ...
  FROM messages m
 WHERE ...;
```

并发 20 个会话、每个 220 条历史时，快速压缩 p95 约为 1.06 秒；单独用户操作的测量结果更能代表点击菜单后的体验：

```text
快速压缩                 27 ms
快速强力压缩             23 ms
压缩后 history 刷新       6 ms
压缩后第一条 checkpoint   7 ms
```

这组测试也验证了压缩后继续对话、切换模型和读取 history 都不会拿到旧数据。

---

## 八、最终结果

最终 5 分钟、64 并发 soak：

```text
请求总数                 228,188
成功率                   100%
吞吐                     761 req/s

p50                       56 ms
p90                      196 ms
p95                      325 ms
p99                      630 ms
max                     2732 ms

超过 500 ms              1.96%
超过 1 s                 0.17%
超过 2 s                 0.012%
超过 5 s                 0%
```

进程总 RSS 峰值为约 890 MB，停压后回落到约 528 MB；WAL 峰值约 62 MB。

80 MB 大数据混合负载：

```text
60 秒增量写              41,850
写 p99                       57 ms
5000 条 history 条件刷新 144,812
条件刷新 p99                  5 ms
list/meta                289,614
list/meta p99                 5 ms
失败                            0
```

这些数字不是“线上永远不会卡”的保证。测试机与生产机的 CPU、磁盘、网络都不同，而且 64 路持续读写本身就是压力场景。但它们把问题从模糊的“有时候很慢”，变成了可以复现、可以约束的尾延迟和资源上限。

---

## 九、怎么自己复跑

```bash
# 并发、租约竞争和读写混合
bun run test:session-stress

# 80 MB 正文、5000 条历史、幂等与同会话竞争
bun run test:session-bigdata

# 快速/强力压缩后刷新、续写和切换模型
bun run test:session-compaction

# SIGKILL 后从 WAL 恢复
bun run test:session-recovery

# 10 分钟、64 并发、结束后再静置 60 秒
STRESS_DURATION_MS=600000 \
STRESS_CONCURRENCY=64 \
STRESS_IDLE_MS=60000 \
bun run test:session-soak
```

压测最后一定要校验数据。能让所有请求返回 `200`，和能让用户重新打开会话后看到正确内容，是两件不同的事。
