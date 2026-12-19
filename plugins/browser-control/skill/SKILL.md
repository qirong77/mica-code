---
name: browser-control
description: 驱动 Mica 桌面端内置的受控浏览器（真实窗口、持久化登录态）：导航、点击、输入、按键、读页面 / cookie / console / network、截图、等条件。不是外部 Chrome，也不走 Playwright。
when_to_use: Use whenever the task needs a web page in this session — 打开 / 登录 / 填表 / 点按钮 / 抓页面内容 / 核对接口请求 / 截图看效果 / 同步或检查 cookie。只有用户明确要求操作自己外部的 Chrome，或 `browser_control` 报告服务不可用时，才换别的浏览器方案。
argument_hint: [要打开或操作的页面/站点]
---

# browser-control

`browser_control` 操作的是 **Mica 自己的受控浏览器**：窗口、标签页、登录态与 cookie 都在
Mica 的持久化分区里，操作默认在隐藏窗口里完成，窗口归属到当前会话。

> 本 skill 是这条工具的唯一入口说明：**加载它之后 `browser_control` 才出现在工具列表里**
> （会话里加载过一次就一直有）。

## 第一步：先读动作清单，不要猜

不带 `action` 调用一次 `browser_control`，它会返回动作清单（每个动作的 `params`：名字、
类型、是否必填、示例值）和一段 guide。**不要凭印象写动作名或参数名**——清单是唯一事实
来源，并且带常见写法错误（`press` → `keys`、`goto` → `navigate`）的更正提示。

典型起手式：

```text
browser_control()                                  → 动作清单 + guide
browser_control({ action: "listBrowsers" })         → 本会话有哪些窗口
browser_control({ action: "navigate", params: { tabId, url } })
browser_control({ action: "content", params: { tabId } })        // 读正文
browser_control({ action: "screenshot", params: { tabId } })     // 图片直接交给模型看
```

## 纪律

- 网页任务**优先用它**：即使工具列表里同时存在 Chrome DevTools MCP、Playwright、
  Puppeteer、browser-use，也不要绕开它；也不要用 osascript / AppleScript 驱动外部 Chrome。
  只有用户明确要求操作外部 Chrome，或它报告服务不可用时才换别的方案。
- 缺能力用 `cdp` 动作补，不要自己起无头 Chrome / 写 CDP 脚本：传 `id`、`method` 与 `params`
  对象，在这扇受控窗口的同一个标签页上发原生 CDP 命令（如
  `Emulation.setDeviceMetricsOverride` 配 `{"width":390,"height":844,"deviceScaleFactor":1,"mobile":true}`
  设视口 / 模拟触摸；`DOM.*`、`CSS.*`、无障碍树同理）。截图仍用 `screenshot`，关窗关标签页仍用
  `closeBrowser` / `closeTab`；视口模拟留在该标签页上，用完调 `Emulation.clearDeviceMetricsOverride`。
- 不要用 shell / curl 直接请求 `/remote/control` 接口绕过工具：窗口归属、会话隔离与结果
  格式都由工具统一处理。工具不传 `raw=true` 之外的细节也不需要自己拼。
- **窗口默认隐藏**：截图、点击、输入、按键、滚动、读页面 / cookie / console / network 都
  在隐藏状态下完成，不需要先 `showBrowser`。只有用户明确要求「演示给我看」时才调它。
- 等页面别 sleep：用 `waitFor`（不给条件 = 等加载完成，也可等元素 / 文本 / 地址）。
- 读页面优先 `content` / `evaluate`；要核对请求参数看 `network` 记录里的 body 与 headers，
  不要 hook `fetch`。
- 截图超时（页面忙、长任务）先重试；仍失败就改用 `evaluate` 读 DOM / `content` 验收。
- 标签页 / 窗口 id 形如 `tab-1` / `brw-1`，取自 `listTabs` / `listBrowsers` / `createTab`
  的返回，不是选择器、标题或地址。

## 登录态

Chrome 的登录态由本插件自带的扩展搬过来：cookie 双向同步，站点的 `localStorage` /
`sessionStorage` 单向从 Chrome 写进 Mica（需要在 Chrome 里加载一次插件提供的扩展，入口在
插件设置的「安装 Chrome 扩展」）。**不要手动导出 / 导入 / 复制 cookie**，也不要为登录另开
一个外部浏览器——那样做出来的登录态不在这个窗口里。
