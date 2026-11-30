# Cloud Sync

Cloud Sync 在多台电脑之间同步 Mica 会话、图片和配置。每台电脑把本地变更加密上传，再拉取同一账号的变更。要在另一台电脑的项目里聊天、运行工具或提交 Git，请使用独立的 [Remote Workspace 插件](../remote-workspace/README.md)。

## 连接与暂停

1. 准备一个支持 `sync` 或 `combined` 的 HTTPS 服务，取得 **API 地址**和服务器密码。自己搭建时可按 [Linux 部署指南](../../apps/sync/README.md#linux-部署) 操作。
2. 在每台电脑打开 **设置 → 插件 → Cloud Sync**，填写相同的服务器地址和密码。例如，服务挂在反代路径下时，地址填 `https://sync.example.com/mica-sync-api/`。
3. **Cloud Sync 的插件开关就是同步开关，默认开启。** 填好设置后，Mica 桌面运行时在后台自动同步，通常每 60 秒一轮。要暂停某台电脑，在那台电脑的插件设置中关闭 Cloud Sync。再次开启后从已有进度继续。

Cloud Sync 和 Remote Workspace 的服务器设置、密码及各自的插件开关都留在本机。可以单独使用其中任何一个插件。

## 同步范围与冲突

| 数据 | 处理方式 |
| --- | --- |
| 会话和图片 | 同步 `sessions/` 中的会话和 `images/` 中的图片。正在运行的会话等本轮结束后再同步。单份本地文档默认上限为 64 MiB。 |
| 配置 | 同步 `config.json`、`conversation-workspace.json`、`storage.json`、`model-rules.json`、`prompt-controls.json`，以及其他插件的设置和启停状态。 |
| 机器身份与私有状态 | `machine.json`、`remote-access.json`、`plugin-data/`、缓存和派生索引只留在本机。同步来的会话保留原有 `originMachineId`。 |

同一文档两边都发生变更时，`updatedAt` 更新的版本生效，时间相同采用服务端版本。客户端确认覆盖时，服务端在 `conflicts/` 中为这个文档保留最近 5 份被覆盖的服务端版本。同步服务保存密文与键名、大小、时间等元数据，解密在客户端进行。
