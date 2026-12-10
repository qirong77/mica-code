# 登录态同步（Cookie + 站点存储）

## 运行诊断

上游流、增量解析、快照、写入与存储搬运按独立方向记录脱敏结果、累计失败/重连次数与恢复耗时；不记录 cookie 身份/值、存储键值、地址或错误原文。依赖健康用 `sync:<方向>` 独立恢复，Chrome 已连接只代表扩展连接，不代表上游与双向同步都正常。正常多宿主端口争用仍不当作服务故障。

排查用两个只看元信息的出口：`GET /storage` 报「搬过哪些来源、各有哪些键」（值一律不返回）；浏览器逐条拒收 cookie 时，拒绝的名字 / 域 / 原因写进插件日志的 `cookie-sync:write-rejected`。逐条拒收不再算传输故障，也不再把补偿拖成永远收不了口。

让 Chrome 和 Mica 受控浏览器（`persist:mica-browser`）共享登录态：**cookie 双向同步**，**站点的 localStorage / sessionStorage 从 Chrome 单向搬进 Mica**。无需全磁盘访问、钥匙串授权；后台自动同步，不在对话区显示按钮或面板。安装入口在 Browser Control 插件的设置页，连接状态与「立即同步」「重新连接」在扩展自己的弹窗里。扩展不需要口令或任何配置，加载完就自动连上。

## 安装

1. 在 Mica 的 Settings → Plugins → Browser Control 点击「安装 Chrome 扩展」。这一步会把内嵌的扩展同步到 `$MICA_HOME/plugin-data/browser-control/extension/`，同时把目录路径复制到剪贴板、在 Finder 里定位它、并打开 Chrome 的扩展页。
2. 在 `chrome://extensions` 右上角打开「开发者模式」，点「加载已解压的扩展程序」，在文件选择框按 ⌘⇧G 粘贴刚复制的目录路径，选中它。
3. 装好即连：没有口令、没有服务地址、没有选项页。点扩展图标能看到连接状态、扩展版本与「立即同步」「重新连接」。

扩展要读页面存储，所以它声明了 `cookies` / `storage` / `alarms` / `scripting` / `tabs` 与 `<all_urls>`。Chrome 里如果「网站访问权限」被设成「点击时」或按站点限制，受限站点上的 cookie 与存储都读不到——出问题时先看这一项。

保持 Mica 桌面端运行。插件服务只监听本机 `127.0.0.1:19387`，不对外网提供服务：它不接受网页来源的请求，也没有共享密钥——边界是回环监听 + `Host` 校验 + 只认 `chrome-extension://` 来源。这意味着本机上的其它进程理论上也能调用它（和大多数本机调试端口一样），不要把这个端口转发到公网。

Chrome 里如果还挂着这条扩展的旧条目（Mica 以前写过的旧目录），先移除它再加载新目录。

## 同步方式

### Cookie（双向）

- Chrome 的 `chrome.cookies.onChanged` 只推送发生变化的条目，服务收到后写入 Mica 受控浏览器。
- Mica 的 Electron `cookies.changed` 向独立事件流发出 `(domain, path, name)` 身份键；服务按域增量回读该条 cookie 的最新状态，再推给 Chrome 扩展，避免把排队中的旧删除事件覆盖到新登录态。
- 扩展的 MV3 service worker 可能被 Chrome 挂起。唤醒/重连时拉一次完整快照，根据扩展本地存储的内容指纹补漏；每分钟的 alarm 只负责重新连接，不每分钟扫描两个浏览器。第一次连接时只复制单边存在的 cookie，同一身份键两边都已有但值不同则不覆盖。离线期间两边都改变且不同的条目也不覆盖。
- 「立即同步」按需跑一次完整比对，不受每分钟 alarm 的节奏限制，并回报统计：比对多少条、写入 Chrome / 写入 Mica 各多少条、因冲突跳过多少条、失败多少条。同一轮里单条写失败只记一条失败，不中断其余条目。
- Chrome 扩展抑制自身写入产生的回声，服务按顺序处理写入、事件和快照，并用递增版本防止旧事件覆盖重连后的新值。只同步默认 Chrome cookie store，不同步分区 cookie（CHIPS）和其它 Chrome Profile。网页 Origin 被拒绝，且不返回 CORS 头。

### 站点存储（localStorage / sessionStorage，Chrome → Mica）

登录态常常不在 cookie 里，而在前端的 token（例如 SaaS 把 JWT 存在 localStorage）。这条线只搬这些：

- **只在页面开着的时候搬。** 内容脚本只能读到「Chrome 里当前打开的那个标签页」，所以触发点是：扩展连接成功、任一标签页加载完成（`tabs.onUpdated` = complete）、每分钟 alarm 扫每个窗口的当前标签页、以及手动「立即同步」扫所有打开的来源。闭着的站点没有存储可读——先在那个站点上逛一次，Mica 这边就有了。
- **按来源（scheme + host + port）搬。** 同一来源在 Chrome 里取第一个标签页；Mica 里所有停在同一来源的标签页都会被写。
- **只覆盖有差异的键，不删 Mica 侧多出来的键。** 值一致就不写；真的改了才写，写完把那个标签页重载一次，应用才会带着新 token 重新启动——否则页面早就读过旧值了。
- **单向：Chrome → Mica。** Mica 是镜像，不回写 Chrome，避免把 agent 会话里的临时状态弄到真实浏览器里。
- 服务把快照放在**内存**里（上限 32 个来源、每个来源 256 KiB / 4000 个键，超了直接拒收），不落盘、不写日志。服务重启后要等下一次触发再搬一遍。
- **不同步** IndexedDB、CacheStorage、Service Worker：它们没有稳定的字符串视图，复制过去只会是半个库；需要那类站点时再单独设计。
- 写入后重载只发生在「值真的变了」的标签页上；已经一致时不写也不刷。

## 运行与归属

卸载扩展或在 Mica 中停用该插件会停止同步。服务跟随 Mica 会话宿主运行、退出时关闭；宿主替换时最多等 15 秒接管。Chrome 扩展离线期间可继续正常浏览，重连后会补漏。

服务内的每条事件不记录 cookie 值与存储内容；首次或重连的全量快照只在本地内存中处理，扩展的 `chrome.storage.local` 只存指纹与同步统计。`extension/README.md` 记录扩展的独立安装方式及 MV3 限制。

旧版直接读写 Chrome 数据库、手动同步的形态不再支持，也不再读取或归档旧设置文件；合并进 Browser Control 之前的独立插件目录与连接口令同样不再产出，`$MICA_HOME/plugin-data/browser-cookie-sync/` 可以直接删掉。

## 自动更新

扩展资源内嵌在二进制里供单文件分发使用。插件每次加载（以及点「安装 Chrome 扩展」时）都会把内嵌资源同步到 `$MICA_HOME/plugin-data/browser-control/extension/`：只有内容真的变了才重写，`extension-meta.json` 里的 `updatedAt` 也只在那一刻推进——它表示这份扩展最近一次被更新是什么时候，不是每次启动的时间。Mica 升级后用户不需要删掉扩展重装。

Chrome 不会自己重读已加载的解压扩展，所以扩展每分钟（跟着重连 alarm）请求一次 `/health`，比对服务端回报的 `extension.fingerprint` 与自己 `version.json` 里的指纹：不一致就调用 `chrome.runtime.reload()` 重载自己。同一个目标指纹重载后仍对不上（例如加载的是手工拷贝的目录）时退避时间翻倍，最长一天一次，不会变成反复重载。运行中的 Mica 还没升级、`/health` 里没有 `extension` 字段时，扩展只记录、不重载。

弹窗常驻一行 `扩展 v<版本> · 上次更新 <时间>`；指纹不一致时那行变成「磁盘上是 vX」，并给一个「立即重载」按钮。

修改 `extension/` 后运行 `bun scripts/generate-cookie-sync-extension-sources.mjs`：它同时产出 `extension/version.json`（版本 + 内容指纹）与 `extensionSources.ts`。改了扩展却不重新生成，`index.test.ts` 的「内嵌资源与 `extension/` 一致」会直接失败。

## 业务观察与补偿确认

四条 cookie 路径、存储搬运及 reconcile 分别记录固定失败码、白名单 HTTP 状态/传输原因、投递与补偿计数，不含 cookie 身份/值、存储键值/内容、地址或错误原文。失败增量增加 repairPending；成功写入单条 cookie 或仅下载快照都不清历史待补偿。扩展完成逐项核对与基线保存后，用快照的单次 deliveryId、revision 和 repairEpoch 向 `/ack` 报告 failed/skipped；只有当前世代且无失败/冲突的确认才关闭补偿。旧回执、重复回执或处理期间产生新失败均不能宣布恢复。服务监听、各同步方向与模型/其他运行健康独立；这些计数是当前服务世代观察，不是完整跨重启账本。
