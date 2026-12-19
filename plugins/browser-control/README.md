# Browser Control

给模型一条 `browser-control` skill 和它背后的 `browser_control` 工具，驱动 Mica 桌面端
内置的受控浏览器：窗口、标签页、登录态与 cookie 都在 Mica 自己的持久化分区里，操作默认在
隐藏窗口里完成。

## skill 与工具的关系

「什么时候用受控浏览器、不要改用 Chrome DevTools / Playwright / osascript 驱动外部 Chrome、
不要 curl 绕过工具」这些纪律写在 `skill/SKILL.md` 里。正文随包内嵌、装配时落盘到
`$MICA_HOME/browser-control/SKILL.md` 再注册（`registerBundledSkill`），工具则声明由这条
skill 打开（`ctx.tools.register(tool, { skill: 'browser-control' })`）：

- **没读过 skill**：system prompt 里只有一行 skill 索引，工具定义不进请求；
- **读过之后**：`browser_control` 从下一次迭代起出现在工具列表里，会话里一直有效；
- 没有工具能力的宿主（配置页的一次性动作宿主）只装配 cookie 同步，不发说明书。

浏览器属于「偶尔用、但一用就要一串约定」的能力，这么做省掉的是每一轮都携带的整份工具定义。

## 工具

`browser_control({ action, params })`：

- 不带 `action`：返回服务端端点目录压成的动作清单（动作名、参数、必填项、返回形状）；
- 带 `action` + `params`：按文档执行一次操作，返回服务端结果；
- 截图默认返回模型可见的图片块，不需要模型读 base64。
- 动作清单里没有的页级能力走 `cdp` 动作（`POST /browser/tabs/:id/cdp`）：在同一个受控
  标签页上发原生 CDP 命令（如 `Emulation.setDeviceMetricsOverride` 设视口），与具名动作
  共用同一把串行锁与超时；`Browser.*` / `Target.*`、关页面、禁用 Network / Page 域的命令
  会被拒绝。

服务地址与会话归属来自桌面运行时注入的 `MICA_BROWSER_URL` / `MICA_BROWSER_OWNER`；
纯 CLI / TUI / `mica exec` 没有这两个变量，插件在这些宿主里不会注册工具（连带也不注册 skill）。

## 登录态同步（Chrome 扩展）

插件自带一个 Chrome MV3 扩展，把 Chrome 的登录态搬到受控浏览器：

- **cookie 双向**：扩展监听 `cookies.onChanged`，通过只监听 `127.0.0.1:19387` 的本机服务
  增量写入受控浏览器；Mica 浏览器的 `cookies.changed` 单独 SSE 只发身份键，插件按作用域
  回读最新值推给扩展。MV3 唤醒 / 重连时才全量对齐，两侧同时改动不自动覆盖。
- **站点存储单向（Chrome → Mica）**：`localStorage` / `sessionStorage` 按来源搬进来——
  登录态的 token 常常只存在这里。只在页面开着时能读到，写进 Mica 同来源标签页后按需重载
  一次；快照只放内存，不落盘、不进日志。IndexedDB / CacheStorage 不同步。

无需全磁盘访问或钥匙串。

安装入口在插件详情的「安装 Chrome 扩展」动作里。点一次就会把扩展同步到
`$MICA_HOME/plugin-data/browser-control/extension/`、把路径复制到剪贴板、在 Finder 里定位
它并打开 Chrome 的扩展页；用户在 `chrome://extensions` 里「加载已解压的扩展程序」选中这个
目录即可，装好之后不需要任何配置（没有口令、没有服务地址）。插件自己的状态行写在同一个
目录的 `data.json`。

详细安装步骤、同步策略与自动更新见 [cookie-sync/README.md](cookie-sync/README.md)。

