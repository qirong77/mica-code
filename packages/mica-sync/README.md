# mica-sync

`createSyncClient` 和 `syncOnce` 用于同步 Mica 配置与会话。`createRemoteClient({serverUrl, token})` 使用同一服务的设备登记、通道和长轮询接口。两端按 `(deviceId, controllerId)` 打开通道，将同一 `conversationId` 的消息发给绑定设备。

两端从 `deriveSpaceKeys(password, 'default')` 得到鉴权令牌和客户端加密密钥。`verifyPassword('workspace')` 核实密码准入、服务模式与账号。`deriveWorkspaceKeys` 用客户端加密密钥、账号 ID 和有向的执行端、控制端机器 ID 派生工作区密钥。`sealRemoteFrame` 和 `openRemoteFrame` 使用该密钥，加密时绑定通道、方向和序号。服务端投递的游标用于读取后续帧。执行端按会话持久化请求编号与轮次序号，重连可查询该请求的状态。授权目录、会话列表、确认问题和对话结果经加密帧传输。

使用流程见 [远程工作区](../../plugins/remote-workspace/README.md)。HTTP 路由见 [同步服务](../../apps/sync/README.md#数据与接口)。

`action.run` 携带工作区绑定、会话 ID、动作和独立的请求编号与序号。`conversation.state` 返回执行端支持的 `actions`、最近一次 `operation` 回执和会话维护状态。控制端从快照判断请求是否已接受，执行端先保存回执再进行提交或压缩。执行进程中断后，可用 `uncertain` 区分结果未知的操作。
