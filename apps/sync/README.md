# mica-sync 服务端

Cloud Sync 插件（`plugins/cloud-sync`）的同步服务。**它保存的只有密文**：会话正文、配置里的 API key、插件口令都不以明文离开客户端，这里能看到的只有路径、大小、时间和上传它的机器 id。

## 运行

```sh
MICA_SYNC_DATA=/var/lib/mica-sync \
MICA_SYNC_PORT=8788 \
MICA_SYNC_HOST=127.0.0.1 \
  bun run apps/sync/server/src/main.ts
```

默认只监听回环。口令走请求头（`x-mica-sync-token`），**明文暴露在公网等于把令牌借出去**，对外必须由 nginx / frp 之类终结 TLS。

## 接口

| 方法与路径 | 说明 |
|---|---|
| `GET /health` | 免鉴权，只看进程活着没 |
| `POST /v1/handshake` | 登记机器（名称、平台、最后在线） |
| `GET /v1/status` | 文档数、机器数、当前游标 |
| `GET /v1/changes?since=&limit=` | 游标之后的变更，只给元数据，不给正文 |
| `GET /v1/documents?key=` | 取一份文档（含密文） |
| `PUT /v1/documents` | 推一份文档；`baseVersion` 对不上回 409 + 当前版本 |
| `DELETE /v1/documents` | 推一个墓碑 |

账号 id = `sha256('mica-sync-account-v1:' + token)` 的前 32 位。服务端不存账号表，收到请求就能算出该读写哪个目录，也就没有「注册账号」这一步会出错。

## 冲突

`baseVersion` 与服务端当前版本不一致时**一律回 409**，由客户端裁决谁赢（`updatedAt` 新的那份，相同取服务端）。服务端不替用户判断时钟可信度。

客户端确认覆盖时带 `force: true`，服务端在覆盖前把旧的那份写进 `conflicts/<key 哈希>/`，每个 key 保留最近 5 份。

## 落盘

```
<data>/accounts/<账号 id>/
  documents/<key 的 sha256 前 32 位>.json   当前版本
  changes.jsonl                             只增的变更日志（游标就是行号）
  machines.json                             注册过的机器
  conflicts/…                               被覆盖的旧版本
  meta.json                                 创建时间
```

文档按 key 的哈希命名：key 里有路径分隔符和大小写差异，直接当文件名在部分文件系统上会撞车；给人看的 key 存在 JSON 里。

## 上限

- 单请求体 96 MiB、单文档 128 MiB（`maxBodyBytes` / `maxDocumentBytes` 可调）。
- 超出请求体上限回 413，并且**不 destroy 连接**——连接一断客户端只会看到「连接被重置」，拿不到原因。

## 测试

```sh
bunx vitest run apps/sync/server/src/server.test.ts
```

覆盖：无令牌拒绝、不同令牌互相看不见、版本连续递增且游标是账号级、409 不写任何东西、强制覆盖留副本、普通编辑不留副本、墓碑、拒绝穿越路径、413、机器注册。
