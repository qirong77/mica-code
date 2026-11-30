# 自托管 mica-cloud

一个 `combined` 进程同时提供文件同步和远程工作区中转。每台电脑在「设置 → 插件 → mica-cloud」填写同一个 HTTPS API 地址和密码。文件同步开关控制会话与配置同步。「连接工作区」单独控制本机的共享和远程访问。详见[插件使用说明](../../plugins/cloud-sync/README.md)。

## Linux 部署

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

日本实例和下方自托管示例使用 systemd 单元名 `mica-cloud-server.service`。进程通过 `MICA_SYNC_SERVICE=combined` 选择服务模式，默认监听 `127.0.0.1:8788`。`MICA_SYNC_HOST`、`MICA_SYNC_PORT` 可覆盖监听地址和端口，`MICA_SYNC_AUTH_FILE` 可指定验证文件路径。日本实例的客户端地址仍为 `https://qirong77.com/mica-sync-api`。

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

文件后端的新装实例可直接启动。使用 Store 的实例先按[使用 Qirong Store](#使用-qirong-store)配置后端。已有实例先完成[停写、备份与配置迁移](#已有实例升级)。确认同一数据目录或 Store 命名空间只有这个单元负责写入后，运行：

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

上例使用 `MICA_SYNC_DATA` 下的文件后端。使用 Store 时，先在 agent 注册专用可写命名空间 `mica-sync`，设置 `retentionDays: 0`，为迁入的数据、最大密文档案、临时提交副本和冲突历史预留配额。只运行一个写入该命名空间的同步进程，包括升级切换期间。

用权限 `0600` 的 `/etc/mica-sync/store.env` 提供网关配置，替换示例令牌。URL 填写网关的 HTTP(S) origin。Store 网关令牌和用户输入的同步密码是独立凭据。

```ini
MICA_SYNC_STORE_URL=http://127.0.0.1:9718
MICA_SYNC_STORE_TOKEN=replace-with-gateway-bearer-token
MICA_SYNC_STORE_NAMESPACE=mica-sync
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

停止旧写入进程后再启动这个单元。运行目录只存放在途上传分片。文档、墓碑、冲突副本、机器登记、游标与提交恢复状态全部通过 Store HTTP 写入远端。网关无法访问、令牌错误、命名空间未登记或对象损坏时，相关请求会报错。`/health` 在 Store 模式下会通过网关核实命名空间可访问；带身份的 `/v1/status` 可核对账号的文档数、机器数和游标。

### 从文件后端迁移到 Store

1. 停止旧服务并备份数据与准入文件。以原始字节导入 `accounts/` 整棵树，Store 对象键使用相对数据根的路径，包括 `accounts/<id>/documents/<hash>.json`、`conflicts/`、`changes.jsonl`、`machines.json` 和 `meta.json`。保留原密码及独立的 `MICA_SYNC_AUTH_FILE`。上传缓存可丢弃。
2. 对照源目录校验导入的键、对象长度及 SHA-256。保持旧服务和新服务都停止，在仓库根目录加载上述网关变量，然后运行离线转换。将 `ACCOUNT_ID` 设为账号 ID，`EXPECTED_CURSOR` 设为备份中最后一条变更的游标。

   ```bash
   MICA_SYNC_STORAGE=store bun run apps/sync/scripts/import-store.ts --account "$ACCOUNT_ID" --expect-cursor "$EXPECTED_CURSOR"
   ```

   多账号可用 `--all` 代替单账号参数。脚本核对连续的游标、文档版本和文档键集合，每 128 条生成一页 `accounts/<id>/changes/<页号>.json`，校验所有页后才发布 v2 `meta.json`。输出包含账号、文档数、页数、末页条数、末游标和源日志 SHA-256。中断后可在停写状态下用原命令重跑。`changes.jsonl` 保留原字节供备份，服务仅读取 v2 页。文档、机器登记和冲突副本沿用原键。
3. `meta.json` 中的 `pending` 记录一个待完成的提交，大文档还会使用同账号下的 `staged.json`。读取和发布前会重放中断的提交。Store 备份应覆盖整个命名空间。需要回到旧版文件服务时，应恢复切换前的一致备份；切换后新增的分页历史需要转换才能供旧版读取。
4. 用原账号检查游标和文档数，读取并解密已有样本，再验证新增、更新和删除。重启服务后复查。大对象按 256 KiB 写入，最多四块并发，末块等待前面各块完成；读回校验按 1 MiB Range 传输。验收时请把代理和客户端超时设到足以覆盖实测最大文档的上传、读回与重试。

## 服务模式

默认 `MICA_SYNC_SERVICE=combined` 在回环端口 8788 提供两组路由。自托管已有的单功能实例可继续使用 `sync`（同步，默认 8788）或 `workspace`（中转，默认 8789）。mica-cloud 校验 `/health` 中的 `service` 为 `combined`，只启用其中一项功能时也填写 `combined` 的 HTTPS 入口。

## macOS 本机运行

仓库内的 launchd 安装脚本使用 `~/.mica-sync`。新装时先在仓库根目录执行 `bash apps/sync/scripts/set-password.sh`，再执行 `sh apps/sync/scripts/install.sh`。已有验证文件的实例直接执行安装脚本重载服务。默认回环端口为 8788，对外访问仍需 HTTPS 反向代理。

## 已有实例升级

1. 记录旧单元及其覆盖配置中的数据目录、Store 环境文件与命名空间、验证文件、服务账户、端口和代理路径。停止并禁用写入同一后端的旧服务，例如旧 combined 单元用 `sudo systemctl disable --now mica-sync@combined.service`。使用其他单元名或进程管理器时，同样停止对应进程并关闭自动启动。确认旧进程退出后，备份数据和验证文件。将原配置应用到 `mica-cloud-server.service`，包括原单元的 drop-in，保留原后端和账户权限。
2. 已有 `authorized-accounts` 或单独配置的 `MICA_SYNC_AUTH_FILE` 时，直接沿用它，跳过设置密码步骤。文件每行是一个由密码派生的账号验证值，用户仍在插件中输入原密码。新的密码会派生另一个账号与解密密钥。
3. 老版本若只有 `accounts/<账号 ID>/`，先确认哪些账号应继续获准访问。管理员可将**已核实归属**的原账号 ID 各写一行到新验证文件，设为仅服务账户可读。客户端仍需原密码解密原数据，账号目录名本身无法还原密码。请保留原 `documents/`、`changes.jsonl` 和 `conflicts/`。
4. 更新程序，运行 `sudo systemctl daemon-reload` 并按第 3 步启动 `mica-cloud-server.service`，核对回环及原公网入口的 `/health` 均返回 `service: combined`。在原电脑用原地址和密码连接，确认原会话和文档数量与升级前一致。

## 数据与接口

同步接口在 `/v1/handshake`、`/v1/changes`、`/v1/documents` 和 `/v1/uploads` 下处理机器登记、增量游标、密文和分片传输。文件模式下，当前文档、变更日志和冲突副本保存在 `<数据目录>/accounts/<账号 ID>/`。服务能看到键名、大小、时间和机器标识，解密密钥留在客户端。

工作区使用 `/v1/remote/devices` 登记、发现和注销设备，使用 `/v1/remote/channels` 投递加密帧、长轮询。中转在内存中维护在线状态、通道和近期帧，重启后客户端重新登记。项目目录、会话列表、Ask 和操作回执经加密通道传送，完整项目和执行会话保留在执行电脑。
