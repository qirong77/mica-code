# 部署 Cloud Sync 和 Remote Workspace 服务

`MICA_SYNC_SERVICE` 默认为 `combined`，一台服务器运行一个实例即可供两个插件使用。准备一个指向这台服务器的域名，在下面的示例中用自己的域名替换 `sync.example.com`。电脑端只需安装 Mica，主动连到这个 HTTPS 地址。

| 插件 | 在每台电脑的「设置 → 插件」中操作 | 接受的服务模式 |
| --- | --- | --- |
| [Cloud Sync](../../plugins/cloud-sync/README.md) | 填 API 地址和密码。插件默认启用，用插件开关暂停或恢复会话、配置同步。 | `sync`、`combined` |
| [Remote Workspace](../../plugins/remote-workspace/README.md) | 填 API 地址和密码，点击「连接」。执行端选择本机共享目录，控制端可留空。点击「断开连接」退出。 | `workspace`、`combined` |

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
sudo git clone --depth 1 --branch mica-services-setup https://github.com/qirong77/mica-code.git /opt/mica-code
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

`%i` 是实例名。`combined` 和 `sync` 默认监听 `127.0.0.1:8788`，`workspace` 默认监听 `127.0.0.1:8789`。`MICA_SYNC_HOST`、`MICA_SYNC_PORT` 可覆盖监听地址和端口，`MICA_SYNC_AUTH_FILE` 可指定验证文件路径。

```bash
sudo tee /etc/systemd/system/mica-sync@.service >/dev/null <<'UNIT'
[Unit]
Description=Mica service (%i)
After=network.target

[Service]
User=mica-sync
Group=mica-sync
WorkingDirectory=/opt/mica-code
Environment=MICA_SYNC_SERVICE=%i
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
sudo systemctl enable --now mica-sync@combined.service
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:8788/health
```

应看到 `{"ok":true,"auth":"password","service":"combined"}`。服务启动失败时运行 `sudo journalctl -u mica-sync@combined -n 30 --no-pager` 查看原因。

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

公网健康响应应与回环相同，未带凭据读取 `/v1/status` 应返回 `401`。两个插件现在都可以填 `https://sync.example.com/mica-sync-api/` 和第 2 步设置的密码。插件会先确认 `/health` 中的 `auth` 和 `service`，然后用密码派生的令牌请求 `/v1/status` 核实账号。

## 分开部署两个服务

若要独立管理同步服务与工作区中转，可以从上面的合并部署切换到两个实例。两个实例默认读取相同的 `authorized-accounts`，客户端沿用同一密码。

```bash
sudo systemctl disable --now mica-sync@combined.service
sudo systemctl enable --now mica-sync@sync.service mica-sync@workspace.service
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:8788/health
curl --retry 5 --retry-connrefused -fsS http://127.0.0.1:8789/health
```

| 对外 API 地址示例 | 去掉前缀后转发到 | `/health` 的 `service` |
| --- | --- | --- |
| `https://sync.example.com/mica-sync-api/` | `127.0.0.1:8788` | `sync` |
| `https://sync.example.com/mica-workspace-api/` | `127.0.0.1:8789` | `workspace` |

在同一个 Caddy 站点中再加一段 `handle_path /mica-workspace-api/*`，其中写 `reverse_proxy 127.0.0.1:8789`。分别访问两个 API 下的 `/health` 核对模式。若运营方另外提供 `/mica-sync/` 和 `/mica-workspace/` 用户说明页，插件应填写页面标明的 **API 地址**。

## macOS 本机运行

仓库内的 launchd 安装脚本使用 `~/.mica-sync`。新装时先在仓库根目录执行 `bash apps/sync/scripts/set-password.sh`，再执行 `sh apps/sync/scripts/install.sh`。已有验证文件的实例直接执行安装脚本重载服务。默认回环端口为 8788，对外访问仍需 HTTPS 反向代理。

## 已有实例升级

1. 记下运行服务实际使用的 `MICA_SYNC_DATA`、验证文件路径、服务账户和代理路径。停写后备份完整数据目录和验证文件。新服务继续指向原目录，保持服务账户的读写权限。
2. 已有 `authorized-accounts` 或单独配置的 `MICA_SYNC_AUTH_FILE` 时，直接沿用它，跳过设置密码步骤。文件每行是一个由密码派生的账号验证值，用户仍在插件中输入原密码。新的密码会派生另一个账号与解密密钥。
3. 老版本若只有 `accounts/<账号 ID>/`，先确认哪些账号应继续获准访问。管理员可将**已核实归属**的原账号 ID 各写一行到新验证文件，设为仅服务账户可读。客户端仍需原密码解密原数据，账号目录名本身无法还原密码。请保留原 `documents/`、`changes.jsonl` 和 `conflicts/`。
4. 更新程序，重启对应实例，再核对公网 `/health`。在原电脑用原密码连接，确认原会话和文档数量与升级前一致。分开部署时，只有同步实例读取和写入同步文档。

## 数据与接口

同步接口在 `/v1/handshake`、`/v1/changes`、`/v1/documents` 和 `/v1/uploads` 下处理机器登记、增量游标、密文和分片传输。当前文档、变更日志和冲突副本保存在 `<数据目录>/accounts/<账号 ID>/`。服务能看到键名、大小、时间和机器标识，解密密钥留在客户端。

工作区使用 `/v1/remote/devices` 登记、发现和注销设备，使用 `/v1/remote/channels` 投递加密帧、长轮询。中转在内存中维护在线状态、通道和近期帧，重启后客户端重新登记。项目目录、会话列表、Ask 和操作回执经加密通道传送，完整项目和执行会话保留在执行电脑。
