# 自托管 mica-cloud

一个 `combined` 进程同时提供 JSON 文件同步和设备登记。每台电脑在「设置 → 插件 → mica-cloud」填写同一个 HTTPS API 地址和密码，文件同步与设备登记随之自动开启；「同步会话与配置」开关只暂停 JSON 文件同步，清掉凭据则两者一起停止。详见[插件使用说明](../../plugins/cloud-sync/README.md)。

## 服务端实现

**生产服务端是 Go 实现**，在 `qirong-application` 仓库的 `apps/mica-cloud-server/fe/`
（单文件静态二进制，不依赖 Node / Bun）。它对外提供完全相同的 HTTP 契约：`/health`、
`/v3/handshake`、`/v3/status`、`/v3/changes`、`/v3/documents`、`/v3/documents/chunk`、
`/v3/uploads/*` 与 `/v1/remote/devices*`，同样按 `x-mica-sync-token` 派生账号、同样写入
Store 的 `accounts-v3/<accountId>/`，所以切换实现不需要改动客户端或迁移数据。

本目录的 TypeScript 服务端（`server/src/`）保留三种用途，不再是部署目标：

1. 协议的参考实现 —— 新增或修改接口时先改这里，再同步到 Go；
2. 本地开发与单测（`bun run apps/sync/server/src/main.ts`）；
3. 端到端对拍 —— `scripts/verify-cloud-sync.sh` 默认跑它，把 `MICA_SYNC_SERVER_BIN`
   指向 Go 二进制即可用同一套断言验证两个实现：

   ```bash
   MICA_SYNC_SERVER_BIN=/path/to/mica-cloud-server-be bash scripts/verify-cloud-sync.sh
   ```

文件同步与设备登记的接口、Store 对象布局、sealed-v3 传输口径在两个实现之间必须保持一致；
改动任一侧都要跑上面两条命令，两条的断言结果应当逐条相同。

## Linux 部署（参考实现）

下面的步骤用于自建实例或验证参考实现本身，使用 Bun 直接运行本仓库的 TypeScript。
日本机上的生产实例不这样部署，见上一节。

以下以新装的 Debian 12、Bash、systemd 和可用 `sudo` 的账户为例。服务使用 Bun 直接运行仓库中的 TypeScript。若服务器已经有同步数据，请先阅读[已有实例升级](#已有实例升级)。

### 1. 安装运行时并取得代码

```bash
sudo apt-get update
sudo apt-get install -y git curl unzip ca-certificates
if ! command -v bun >/dev/null; then
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
sudo install -D -m 0755 "$(command -v bun)" /opt/mica-sync-bin/bun
sudo git clone --depth 1 https://github.com/qirong77/mica-code.git /opt/mica-code
getent passwd mica-sync >/dev/null || sudo useradd --system --user-group --home-dir /var/lib/mica-sync --shell /usr/sbin/nologin mica-sync
sudo install -d -m 0700 -o mica-sync -g mica-sync /var/lib/mica-sync
```

### 2. 为新实例设置密码

通过 SSH 在服务器上运行下列命令，按提示输入同一密码两次，至少 8 个字符。输入不会回显。脚本通过标准输入接收密码，仅在数据目录中创建权限为 `0600` 的 `authorized-accounts` 验证文件，已有同名文件时会退出。

```bash
sudo -u mica-sync env PATH=/opt/mica-sync-bin:/usr/bin:/bin MICA_SYNC_DATA=/var/lib/mica-sync \
  bash /opt/mica-code/apps/sync/scripts/set-password.sh
```

无人值守的新装也可从部署系统已提供的私有文件传入一行密码。下面是与上一步二选一的方式，`/run/secrets/mica-sync-password` 由管理员事先提供，服务账户只需要写数据目录。

```bash
sudo sh -c 'exec sudo -u mica-sync env MICA_SYNC_DATA=/var/lib/mica-sync /opt/mica-sync-bin/bun run /opt/mica-code/apps/sync/scripts/set-password.ts < /run/secrets/mica-sync-password'
```

### 3. 安装 systemd 单元

日本实例和下方自托管示例使用 systemd 单元名 `mica-cloud-server.service`。进程通过 `MICA_SYNC_SERVICE=combined` 选择服务模式，默认监听 `127.0.0.1:8788`。`MICA_SYNC_HOST` 可指定回环地址，`MICA_SYNC_PORT` 指定端口，`MICA_SYNC_AUTH_FILE` 指定验证文件路径。日本实例的客户端地址仍为 `https://qirong77.com/mica-sync-api`。

```bash
sudo tee /etc/systemd/system/mica-cloud-server.service >/dev/null <<'UNIT'
[Unit]
Description=mica-cloud-server
Conflicts=mica-sync@combined.service mica-sync@sync.service
After=network.target mica-sync@combined.service mica-sync@sync.service

[Service]
User=mica-sync
Group=mica-sync
WorkingDirectory=/opt/mica-code
Environment=MICA_SYNC_SERVICE=combined
Environment=MICA_SYNC_HOST=127.0.0.1
Environment=MICA_SYNC_DATA=/var/lib/mica-sync
ExecStart=/opt/mica-sync-bin/bun run apps/sync/server/src/main.ts
Restart=on-failure
RestartSec=3
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
```

文件后端的新装实例可直接启动；sealed-v3 使用独立的 `accounts-v3/` 前缀，不读取旧 `accounts/`。使用 Store 的实例先按[使用 Qirong Store](#使用-qirong-store)配置后端。已有实例先完成[停写、备份与配置迁移](#已有实例升级)。确认同一数据目录或 Store 命名空间只有这个单元负责写入后，运行：

```bash
sudo systemctl enable --now mica-cloud-server.service
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:8788/health
```

应看到 `{"ok":true,"auth":"password","service":"combined"}`。`service` 字段报告进程的服务模式。服务启动失败时运行 `sudo journalctl -u mica-cloud-server.service -n 30 --no-pager` 查看原因。

### 4. 配置 HTTPS 入口

在新服务器上可使用 Caddy 自动申请证书。先将域名 DNS 指向服务器，并允许入站 TCP 80、443。安装 Caddy，将下面的站点块加入 `/etc/caddy/Caddyfile`，保留文件里的其他站点。如果已有 HTTPS 反向代理，可直接在原代理中配置同样的路由。

```bash
sudo apt-get install -y caddy
sudoedit /etc/caddy/Caddyfile
```

```caddyfile
sync.example.com {
    handle_path /mica-sync-api/* {
        reverse_proxy 127.0.0.1:8788
    }
}
```

`handle_path` 会去掉 `/mica-sync-api`，例如 `/mica-sync-api/health` 转发到后端 `/health`。使用 Nginx 时，对应写法是在已配置 TLS 的 `server` 内加入 `location /mica-sync-api/ { proxy_pass http://127.0.0.1:8788/; }`，保留 `proxy_pass` 末尾的 `/`。

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -fsS https://sync.example.com/mica-sync-api/health
curl -sS -o /dev/null -w '%{http_code}\n' https://sync.example.com/mica-sync-api/v1/status
```

公网健康响应应与回环相同，未带凭据读取 `/v1/status` 应返回 `401`。合并插件中填写 `https://sync.example.com/mica-sync-api/` 和第 2 步设置的密码。客户端会先确认 `/health` 中的 `auth` 和 `service`，然后用密码派生的令牌请求 `/v1/status` 核实账号。

## 使用 Qirong Store

上例使用 `MICA_SYNC_DATA` 下的文件后端。使用 Store 时，在 agent 注册专用的新命名空间，例如 `mica-sync-v3`，设置 `retentionDays: 0`，为迁入数据、最大文件和在途的新版本预留配额。同一命名空间只运行一个写入进程，包括升级切换期间。

用权限 `0600` 的 `/etc/mica-sync/store.env` 提供网关配置，替换示例令牌。URL 填写网关的 HTTPS origin，本机回环网关可以使用 HTTP。Store 网关令牌和用户输入的同步密码是独立凭据。

```ini
MICA_SYNC_STORE_URL=http://127.0.0.1:9718
MICA_SYNC_STORE_TOKEN=replace-with-gateway-bearer-token
MICA_SYNC_STORE_NAMESPACE=mica-sync-v3
```

用 `sudo systemctl edit mica-cloud-server.service` 为新单元添加以下 `[Service]` 覆盖配置，指定环境文件、私有运行目录和既有准入文件。`EnvironmentFile` 必须可读。`MICA_SYNC_STORAGE=store` 要求完整 Store 配置，即使三个 Store 变量均遗漏也会拒绝启动。未指定后端时，填写任何 Store 变量都会要求另外两项齐全；全部省略则使用文件后端。显式 `MICA_SYNC_STORAGE=file` 与 Store 变量同时出现会阻止启动。

```ini
[Service]
Environment=MICA_SYNC_STORAGE=store
EnvironmentFile=/etc/mica-sync/store.env
RuntimeDirectory=mica-sync
RuntimeDirectoryMode=0700
Environment=MICA_SYNC_DATA=/run/mica-sync
Environment=MICA_SYNC_AUTH_FILE=/var/lib/mica-sync/authorized-accounts
```

停止旧写入进程后再启动这个单元。运行目录 `uploads-v2/` 保存有时限的上传分片和提交回执。当前文档、墓碑、机器登记、游标与提交恢复状态通过 Store 写入。网关无法访问、令牌错误、命名空间未登记或对象损坏时，相关请求会报错。`/health` 在 Store 模式下通过网关核实命名空间可访问。带身份的 `/v2/status` 可核对账号的文档数、机器数和游标。

### 文件同步 sealed-v3 的 Store 布局

为新协议注册独立的影子 namespace，例如 `mica-sync-v3`。文件后端使用新的数据目录，采用 `accounts-v3/<accountId>/`；以下表格中的对象路径都相对于该目录。

| 对象 | 内容 |
| --- | --- |
| `documents/<documentId>.json` | 原记录的 key、kind、hash、size、updatedAt、version、machineId 和可选 deleted，去掉 sealed。documentId 为 UTF-8 key 的 SHA-256 前 32 位小写 hex。 |
| `content/<documentId>/<hash>` | 活文档的完整原字节，hash 为原字节的完整 SHA-256 小写 hex。会话可作为 UTF-8 JSON 直接读取，附件保留原格式。墓碑无正文。 |
| `changes/<page>.json` | 原分页变更日志，每页 128 条，第一页编号为 0。迁移保留原字节、游标与文档版本。 |
| `machines.json` | 保留原机器登记。 |
| `meta.json` | 格式 version 为 3，保留 createdAt、cursor、documents。pending 表示在途发布，正常停写后应为空。 |

旧密文 Store 的 `meta.json` 格式号为 2。停写并备份旧 namespace、准入文件和单元配置，保留原密码。用 `MICA_SYNC_STORE_NAMESPACE` 指向**源** namespace，在仓库根目录对每个账号运行迁移和只读复核。示例中的私有文件由管理员提供，只包含一行原同步密码。

```bash
bun run apps/sync/scripts/migrate-plaintext.ts --account "$ACCOUNT_ID" --shadow "$SHADOW_NAMESPACE" < /run/secrets/mica-sync-password
bun run apps/sync/scripts/migrate-plaintext.ts --account "$ACCOUNT_ID" --shadow "$SHADOW_NAMESPACE" --verify-only < /run/secrets/mica-sync-password
```

迁移逐份解密并校验源记录、目标字节和 SHA-256，最后发布目标 `meta.json`。旧冲突快照的头保留在 `conflicts/`，同名 `.bin` 保存对应原字节。对于 v1 文件后端，先将停写备份的 `accounts/` 导入独立的临时 Store namespace，用 `bun run apps/sync/scripts/import-store.ts --account "$ACCOUNT_ID" --expect-cursor "$EXPECTED_CURSOR"` 在临时库生成 v2 分页索引，再以上述命令迁移到影子 namespace。新文件后端也可使用经过核验的影子对象树，按相对路径导出到全新服务目录。

用原验证文件启动指向影子 namespace 的单一写入者，在回环地址核对游标、文档数量，并读取会话和附件核对 SHA-256，再切换 HTTPS 入口。回滚须停写并将服务和数据成对切回旧库，切换后产生的新写入需先对账。

## 服务模式

默认 `MICA_SYNC_SERVICE=combined` 在回环端口 8788 提供两组路由。自托管已有的单功能实例可继续使用 `sync`（同步，默认 8788）或 `workspace`（中转，默认 8789）。mica-cloud 校验 `/health` 中的 `service` 为 `combined`，只启用其中一项功能时也填写 `combined` 的 HTTPS 入口。

## macOS 本机运行

仓库内的 launchd 安装脚本使用 `~/.mica-sync`。新装时先在仓库根目录执行 `bash apps/sync/scripts/set-password.sh`，再执行 `sh apps/sync/scripts/install.sh`。已有验证文件的实例直接执行安装脚本重载服务。默认回环端口为 8788，对外访问仍需 HTTPS 反向代理。

## 已有实例升级

1. 记录旧单元及其覆盖配置中的数据目录、Store 环境文件与命名空间、验证文件、服务账户、端口和代理路径。停止并禁用写入同一后端的旧服务，例如旧 combined 单元用 `sudo systemctl disable --now mica-sync@combined.service`。使用其他单元名或进程管理器时，同样停止对应进程并关闭自动启动。确认旧进程退出后，备份数据和验证文件。将原配置应用到 `mica-cloud-server.service`，包括原单元的 drop-in，保留原后端和账户权限。
2. 已有 `authorized-accounts` 或单独配置的 `MICA_SYNC_AUTH_FILE` 时，直接沿用它，跳过设置密码步骤。文件每行是一个由密码派生的账号验证值，用户仍在插件中输入原密码。新的密码会派生另一个账号与解密密钥。
3. 老版本若只有 `accounts/<账号 ID>/`，先确认哪些账号应继续获准访问。管理员可将**已核实归属**的原账号 ID 各写一行到新验证文件，设为仅服务账户可读。客户端仍需原密码解密原数据，账号目录名本身无法还原密码。请保留原 `documents/`、`changes.jsonl` 和 `conflicts/`。
4. 完成上文影子库的离线迁移和复核。将服务配置切到影子库，更新程序，运行 `sudo systemctl daemon-reload` 并按第 3 步启动 `mica-cloud-server.service`，核对回环及原公网入口的 `/health` 均返回 `service: combined`。在原电脑用原地址和密码连接，确认原会话和文档数量与升级前一致。

## 数据与接口

文件同步 sealed-v3 使用 `/v3/handshake` 登记机器，`/v3/changes` 读取增量，`/v3/documents` 按 `baseVersion` 写入或删除。普通正文先在客户端用 AES-256-GCM 封装；逻辑 hash/size 只作为加密证明的一部分，HTTP 正文、Store `content/` 和分片均为密文。大文档通过 `POST /v3/uploads` 登记，以 `application/octet-stream` 请求体逐片 PUT，提交时服务端只核对密文传输长度、传输 SHA-256 和基线版本，客户端再核对逻辑正文。重复登记返回缺片序号，重复提交返回原回执。下载按密文字节偏移读取，客户端先验传输 hash/size，再验 AES-GCM、逻辑 hash/size。版本冲突返回 HTTP 409 和当前加密元数据。旧 `/v2` 工具保留在隔离的 legacyV2 测试/迁移入口，不由桌面插件调用。

文件传输使用标准 HTTPS，可由部署方审计密文请求。服务端与 Store 读取权限主体不能从普通文件同步对象读取原文；拥有同步密码的客户端负责解密。`GET /health` 必须声明 `fileSync: sealed-v3`，否则桌面客户端拒绝同步且不请求旧 `/v2` 上传路径。旧明文数据库不自动复制到 sealed-v3 空间；已存在的旧本地检查点也会阻断新客户端，须由管理员停写、离线核对后按独立影子库迁移。

设备使用 `/v1/remote/devices` 登记、发现和注销。中转只在内存中维护设备在线状态，重启后客户端重新登记；不保存项目目录、会话列表、消息、工具输出或执行通道。
