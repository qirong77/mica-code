# mica-sync

`createSyncClient` 和 `syncOnce` 用于同步 Mica 的 JSON 配置与会话，也支持由桌面宿主显式提供的托管小文档。托管文档使用 `desktop/*.json` 云键、独立的本地读写与三方合并，不假设它位于 `MICA_HOME`；宿主负责校验和原子落盘。`createDeviceClient({serverUrl, token})` 只负责设备登记、注销和设备列表查询，不承载会话执行。

文件 API 使用 `/v3/` 加密协议。`createSealedSyncClient` 在客户端用 AES-256-GCM 封装普通文档；服务端只看到密文 envelope / 密文分片。逻辑 hash/size 用于冲突与本地内容校验，传输 hash/size 用于密文完整性和 CAS 之外的传输校验，版本仍是服务端的 CAS 基线，分片按传输字节切分。`syncOnce` 先接收连续的游标页，持久化待处理变更，然后让下载与上传同时推进：下载流逐条核对远端变更，上传流只发本轮不涉及的那些本机文件（首次全量拉取不必让本机改动排队等它跑完）；同一条文档同一时刻只交给一条流。传入 `checkpoint(state, batch)` 保存已确认的变更与待办，用 `progress({direction, count})` 获取传输方向和数量。传入长期持有的 `createDocumentTracker(home)` 可以只扫描发生变化的路径，监听失效或定期复查时才核对全目录。修改提交使用文档版本比较，冲突会留到拉取阶段处理。服务端未在 `/health` 声明 `sealed-v3` 时客户端拒绝连接，不回退到 `/v2/`。

大文档按分片传输。临时断线后，客户端用原上传 ID 和分片序号重试，提交回执丢失时也沿用该上传 ID。分片和回执最多尝试 4 次，取消同步会中断等待。常规请求默认等待 30 秒，分片的最终提交默认等待 120 秒。整轮预算内没有回音时抛 `SyncTimeoutError`（`name` 为 `TimeoutError`，状态 504），消息写明等了几秒和是哪一次请求；这类失败不重试，留给下一轮。设置 `timeoutMs` 可显式指定这两类请求的等待时间。

两端从 `deriveSpaceKeys(password, 'default')` 得到鉴权令牌和客户端加密密钥。合并插件通过 `verifyPassword('combined')` 核实密码准入、服务模式与账号。设备登记请求只携带机器 id、昵称和平台；JSON 文件正文由 sealed-v3 文档客户端加密后传输。

桌面插件 mica-cloud（`cloud-sync`）为 JSON 文件同步和设备登记提供同一组 `serverUrl` 与 `password`。日本实例使用 `https://qirong77.com/mica-sync-api`，自建服务使用 `combined` 模式。客户端按服务地址和账号核对同步游标归属。[客户端设置](https://github.com/qirong77/mica-code/blob/main/plugins/cloud-sync/README.md) · [服务端路由与部署](https://github.com/qirong77/mica-code/blob/main/apps/sync/README.md)
