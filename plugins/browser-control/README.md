# Browser Control

给模型一个 `browser_control` 工具，驱动 Mica 桌面端内置的受控浏览器：窗口、标签页、
登录态与 cookie 都在 Mica 自己的持久化分区里，操作默认在隐藏窗口里完成。浏览器任务
的优先级由插件注入的系统提示词说明：不要改用 Chrome DevTools / Playwright / osascript
驱动外部 Chrome，除非用户明确要求，或插件报告服务不可用。

## 工具

`browser_control({ action, params })`：

- 不带 `action`：返回服务端端点目录压成的动作清单（动作名、参数、必填项、返回形状）；
- 带 `action` + `params`：按文档执行一次操作，返回服务端结果；
- 截图默认返回模型可见的图片块，不需要模型读 base64。

服务地址与会话归属来自桌面运行时注入的 `MICA_BROWSER_URL` / `MICA_BROWSER_OWNER`；
纯 CLI / TUI / `mica exec` 没有这两个变量，插件在这些宿主里不会注册工具。

## Browser Cookie Sync

同一个插件里附带原 `browser-cookie-sync` 的实现：Chrome MV3 扩展监听
`cookies.onChanged`，通过只监听 `127.0.0.1:19387`、要求 Bearer 口令的本机服务增量写入
受控浏览器；Mica 浏览器的 `cookies.changed` 单独 SSE 只发身份键，插件按作用域回读最新
值推给扩展。MV3 唤醒 / 重连时才全量对齐，两侧同时改动不自动覆盖；无需全磁盘访问或
钥匙串。

安装入口在插件详情的「安装 Chrome 扩展」动作里：它展示扩展目录、服务地址与连接口令。
扩展资源保留在 `$MICA_HOME/plugin-data/browser-cookie-sync/`（与合并前一致），已经装好的
扩展不必重装；插件自己的状态行写在 `$MICA_HOME/plugin-data/browser-control/data.json`。

详细安装步骤、同步策略与自动更新见 [cookie-sync/README.md](cookie-sync/README.md)。

