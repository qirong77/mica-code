# Web 会话加载交接

2026-11-30。本轮修复已在源码工作区通过定向测试和隔离浏览器验收。检查时，实际运行的桌面 Web 入口仍引用 `index-BIHdDSr0.js` 和 `runtime-boot-v3.js`。本次新增改动待随下次桌面版本构建、重启后生效。

## 用户看到的变化

- 打开 `/?session=<id>` 时，首个聊天视图直接读取目标会话。已有页签保留节点身份，新页签的工作目录可随恢复响应返回。侧栏索引慢时也能阅读正文。
- 单次会话读取含响应正文限时 12 秒。第一次失败就显示原因并提供「重试」。已有正文继续显示，网络恢复后错误提示自动消失。读请求串行重试，用户可跳过退避时间，隐藏的会话在切回时补读。
- 启动时并行读取环境和共享工作区。短暂网络错误会再读一次。持续失败时显示「重新加载」，成功取回快照后才挂载会写入共享状态的组件。主模块下载停住时，HTML 占位也会显示保留当前会话地址的重载入口。
- 宿主按文件大小选择解析方式。512 KiB 以内走异步文件读取和进程内投影，超过阈值交给 Worker。缺失或损坏的存档会显示读取错误。有租约、尚待首次落盘的会话继续显示运行态，确实为空的存档正常打开。

## 实测

| 检查项 | 结果 | 口径 |
| --- | --- | --- |
| 普通会话首次读取 | 中位数 37.34 ms → 3.36 ms | 同 9 份 322–379 KiB 存档。Node 下交替运行强制 Worker 和新的默认读取路径，每次用新 reader，计时到历史及元数据投影完成 |
| 运行中实例的大存档恢复 | 首次 143.9 ms，紧接着再读 1.2 ms | 45.49 MiB 文件，回环 HTTP `chat:restore`，含响应体接收，返回 32 行 |
| 首页直接引用的资源 | 359,532 B → 331,958 B，减少 7.67% | 相同产物，1 份 HTML 和 10 个 JS/CSS，客户端声明接受 gzip、br。逐项比较旧实例和新发送器，解码结果一致。仅计响应体，后续动态导入另计 |
| 浏览器正文停传 | 约 12.03 秒出现超时，可重试成功 | 隔离的 Chrome、实际渲染代码、回环测试接口。接口先返回 200 和少量正文，再暂停传输。测试端观察到请求被取消 |
| 当前运行入口 | 本机健康检查 200，公网入口 302 到登录页，登录页 200 | 本次公网检查走未登录路径。登录后的公网首屏耗时与高分位延迟仍待新版本实测 |

该实例经公网反代和 frp 回到 Mac。在检查前 24 小时的本机 frpc 日志中，共看到 173 次控制连接登录成功，21 条 Mica 回环目标连接被拒绝的警告。前者是共享隧道的日志计数，用户受影响的次数和持续时间需要按请求时间与反代日志对齐。检查时本机端口在监听。

## 验证和代码入口

在仓库根目录运行以下命令。该组桌面测试覆盖 14 个文件，本次 114 项通过。在 `2f7d1cf3` 加上本轮源码的隔离副本中，`bun run typecheck` 通过。交接时共享工作区还有进行中的插件配置改动，`readPluginStatusRows` 的 HTTP 路由及页面引用未接完，全仓类型检查报告 TS2741、TS6133。集成时应复查这条命令。

浏览器另外验证了共享工作区读取失败时零写入、侧栏停滞时的会话直达、502 后手动重试、SSE 自动恢复保留已读正文、正文停传取消，以及主模块停滞时的重载链接。

```sh
bun run typecheck
(
  cd apps/desktop || exit 1
  npm test -- \
    src/renderer/src/ChatView.test.jsx src/renderer/src/chat-resync.test.js \
    src/renderer/src/env-boot.test.js src/renderer/src/workspace.test.js \
    src/renderer/src/ui-state.test.js src/renderer/src/transport-resync.test.js \
    src/renderer/src/plugins-details.test.js src/renderer/src/chat-cache.test.js \
    src/renderer/src/chat-history-pages.test.js src/host/chat-history-page.test.js \
    src/host/session-reader.test.js src/host/chat-restore.test.js \
    src/server/static-response.test.js src/server/json-response.test.js
)
git diff --check
```

| 现象 | 从哪里查 |
| --- | --- |
| 整页停在「正在载入…」 | 在浏览器 Network 看 HTML、主模块、`/api/env` 与 `ui-state:get`。启动顺序在 `renderer/src/main.jsx` 和 `transport.js`，成功挂载的阶段计时可读 `window.__micaStartupTiming` |
| 已有界面，正文停在「正在加载会话…」 | 查看 `/api/invoke` 中 `chat:restore` 的状态、首字节和下载时间。`ChatView.jsx` 合并历史与实时事件，`chat-resync.js` 管理退避和可见性 |
| 某条会话持续报读取错误 | `host/chat.js` 汇合历史、元数据与运行态。`host/session-reader.js` 按文件签名共享读取，`session-projection.js` 生成页面需要的字段 |
| 静态资源传输慢 | `server/static-response.js` 负责内容协商。看响应的 `Content-Encoding`、传输字节和缓存命中。SSE 和 JSON 各有独立响应路径 |

上表的源码路径均相对 `apps/desktop/src/`。

## 下一次公网验收

桌面版本更新后，先从本机确认入口主脚本的哈希，再用已登录的公网浏览器打开同一条会话。分别记录首次加载和再次打开时，从导航到正文可见的时间，并保留慢请求的时间、通道、状态码、首字节和下载耗时。遇到 502 时，把该时间与反代及 frpc 日志对齐，核查 Mac 端监听状态。构建命令和产物位置见[构建说明](../agent/build.md)。
