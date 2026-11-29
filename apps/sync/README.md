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

### 部署到本机（launchd）

```sh
sh apps/sync/scripts/install.sh     # → ~/Library/LaunchAgents/com.qirong.mica-sync.plist
```

它把启动脚本装到 `~/Library/Application Support/qirong/mica-sync/`，数据落
`~/.mica-sync`，日志同目录 `server{,.err}.log`。脚本用 `command -v bun` 解析运行时，
不钉死 node 版本。对外入口是 188 的 `/mica-sync-api/` → frp 隧道 19119 → 本机 8788：

```
其他机器 ──HTTPS──► qirong77.com/mica-sync-api/ ──► 188 nginx ──► 127.0.0.1:19119
                                                                      │ frp
                                                                      ▼
                                                   本机 127.0.0.1:8788（密文落盘）
```

188 上只转发、不落数据，与 `apps/store` 同一套思路。

### 同步只走插件

增量同步由 `plugins/cloud-sync` 负责：扫描 → 内容哈希比对 → 只传变化的部分，
服务端保存游标，另一台机器按游标拉增量。仓库里不再保留一次性的批量推送脚本——
那种「一次把整台机器推上去」的工具既会重复数据，也让同步状态出现两个来源。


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
| `POST /v1/uploads` | 大文档开一个分片会话，返回 `uploadId` |
| `PUT /v1/uploads/:id/parts?index=N` | 送第 N 片密文（单片 ≤ 4MB，实际用 256KB） |
| `POST /v1/uploads/:id/commit` | 拼装 → 入库；缺片回 409 + `missing` 列表 |
| `GET /v1/documents/chunk?key=&offset=&length=` | 分片读取密文（默认 256KB 一片，上限 512KB） |

### 为什么读也要分片

和写对称。单次 GET 一份 3–5MB 的会话，响应体会在隧道里被截断——写有分片、读
没有，就会出现「上传成功、读不回来」。分片读返回的仍是密文，服务端全程看不到
明文；调用方按 `total` 拼回整份再解密。

实测：2700 个对象 / 1221MB 全量回读校验，`一致 2700、不一致 0、缺失 0`。

> 早期版本有一个 `GET /v1/quick`，把写入伪装成读请求。它没有任何调用方，且
> 让流量看起来不像它实际在做的事——这类规避检测的设计不该留在同步链路里，
> 已删除。同步走固定的 `PUT` / `POST + PUT` 分片，压缩与端到端加密不变。

### 分片上传

隧道的实测边界是「单次 ≤1MB 稳定、10MB 必断」，而单个会话可能有 20MB。分片把
密文当字节流切开，每片一个请求：断一片只重传那一片。语义与 `PUT /v1/documents`
完全一致——提交时才入库，中途放弃不留半份文档。

分片落在 `<data>/uploads/<账号>/<uploadId>/`，与文档目录分开；`meta.json` 里记
`parts`/`iv`/`tag`，提交时按序号拼回 `ciphertext`。缺任何一片都返回 409 而不是
用残缺密文覆盖已有版本。超过 6 小时没提交的上传由定时清理删除。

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

## 远程会话中转

除了搬文件，这个服务还承担一件事：让 A 电脑操作 B 电脑。**它不打开任何一方的端口**，两台机器都主动连到这里；中转只做「给帧编号、按方向投递」，正文是客户端加密后的字符串。

```text
执行端（家里） ──POST 注册 / GET 长轮询──▶ 同步服务 ◀──POST 投帧 / GET 长轮询── 控制端（公司）
```

| 方法与路径 | 用途 |
|---|---|
| `POST /v1/remote/devices` | 执行端登记自己：机器 id、名字、平台（**目录列表不上传**） |
| `GET /v1/remote/devices` | 控制端列出当前账号的设备与在线状态（未配对也可见） |
| `POST /v1/remote/devices/:id/heartbeat` | 心跳（长轮询也会顺手刷新在线） |
| `POST /v1/remote/channels` | 打开或加入一条通道；身份是 `(deviceId, controllerId)`，缺 `controllerId` 或它和 `machineId` 对不上都是 400 |
| `GET /v1/remote/channels?deviceId=` | 执行端枚举「谁连过我」：通道 id、对端机器 id、游标、对端在不在 |
| `POST /v1/remote/channels/:id/frames` | 投一帧（密文） |
| `GET /v1/remote/channels/:id/frames?since=&role=&wait=` | 长轮询：有新帧立刻回，没有就挂到 `wait`（上限 25 秒） |
| `POST /v1/remote/channels/:id/close` | 关闭通道，挂着的读请求立刻返回 |

约束：

- **没有文件接口。** 这条链路只接受 JSON 请求体里的字符串，单帧密文上限 96 KiB；没有分片、没有上传、没有下载。
- **服务端不落盘。** 设备、通道、帧都只在内存里（按账号隔离，闲置 6 小时的通道回收），进程重启即清空；客户端按游标重新对齐。
- **服务端不知道有哪些项目。** 设备登记只有机器 id / 名字 / 平台 / 最后在线；授权目录由执行端在**配对后的加密通道**里发给控制端，所以这个进程被拿下也拿不到目录列表、密钥或正文。
- **服务端读不到内容。** 帧的 AAD 绑定「通道 / 方向 / 序号」，搬到别的通道或重放旧序号都会解密失败。
- **长轮询不进同步队列。** 它挂十几秒，排进 `serialize()` 会把同步一起堵死。
- **一个控制端一条通道。** 通道的身份只有 `(设备, 控制端)` 一种形状：一台设备可以同时挂多个控制端，一方离开、关页面、通道被回收，都不影响另一个人那条，也没有「先到先得、后来者 409」这条路径。每台设备最多保留 24 条通道，到顶踢掉最久没动的那条（密钥在客户端，重开即恢复）。
- **relay 不是信任边界。** 同一账号里的其他机器（知道同步口令的那些）能登记、能枚举通道、能读到密文、也能关掉一条通道；它们读不到也伪造不了任何一帧——真正的边界是配对后那对密钥。所以客户端必须容忍「解不开的帧」并按游标跳过，而不是把它当成协议错误。

### 配对：通道密钥不是同步口令

知道同步口令的每台机器都能算出同一把空间密钥，所以「谁在操作这台电脑」不能只靠口令。执行端 B 在界面上生成一个**一次性短期邀请码**，你把它抄到控制端 A：

```text
MICA1.<执行端机器 id 的 base64url>.<32 字节秘密的 base64url>
```

- 码默认 10 分钟有效、用一次即焚；B 侧只保留它的秘密，不写明文码。**码只认证握手，不参与流量密钥。**
- A 生成一次性 X25519 密钥对，把公钥、自己的机器 id、名字、平台用码派生出的 PSK（`HMAC-SHA256(秘密, "mica-pair-v2:psk")`）加密后投进通道；B 在心跳里枚举连过自己的通道，用待用码逐个试解，解开后生成自己的一次性密钥对，回一句带 `bPub` 与密钥确认码的 ACK。
- 两边各自算同一段认证材料（协议版本、账号、两端机器 id、两把一次性公钥），
  `通道密钥 = HKDF-SHA256(X25519 共享秘密, salt = PSK, info = 那段材料)`。**共享秘密需要两把私钥之一**，
  所以码用过、过期之后，就算有人拿到旧码 + 两端公开 id + 两把公钥，也算不出通道密钥。
- B 首次配对成功时**钉住 A 的公钥**：同一个控制端再来只对这把公钥补 ACK（同一把 `bPub`、同一个确认码，密钥不变）；
  换一把公钥就是冒充——即使邀请码还没过期、机器 id 也抄对了。要换密钥只能先撤销再配对。
- 私钥不进任何一帧：A 的握手私钥只在本机、只在重试窗口（30 分钟）内保存，供「ACK 丢了用同一个码重试」；B 的握手私钥用完即弃，不落盘。
- B 可以随时撤销一个控制端：删掉本地记录（连同钉住的公钥）+ 关掉那条通道，A 手里的钥匙立刻变成没人认的钥匙（relay 上没有可吊销的东西，也不需要）。

配对与撤销的实现在 `plugins/cloud-sync/remote-pairing.js`（`createRemotePairing`），密钥只落在本机 `remote-pairing.json`（0600）。协议细节与边界由 `plugins/cloud-sync/remote-pairing.test.ts` 覆盖。

```sh
bunx vitest run apps/sync/server/src/remote.test.ts
bunx vitest run plugins/cloud-sync/remote-pairing.test.ts
```

覆盖：注册与列表（不含目录）、投递与解密、长轮询的即时返回与超时、多控制端分道互不串线、缺 `controllerId`／身份不一致 400、执行端枚举通道与 `controllerMachineId`、通道上限淘汰、心跳过期离线、跨账号隔离、超大帧 413、关闭通道唤醒等待者、线上字节里没有明文；以及配对的重放、过期、一次性（含 ACK 丢包重发）、**旧码 + 公开材料推不出流量密钥**、**公钥钉住后换钥即冒充**、跨账号、撤销后再授权、多控制端、枚举节流与落盘权限。
