# Computer Use

让模型直接操作 macOS 桌面——**先看快照（`@id` + diff）、按打扰最小的方式动手、动键鼠之前先问过用户**；权限状态显示在配置页这个插件自己的详情里。

## 它由四块组成

| 块 | 位置 | 说明 |
| --- | --- | --- |
| skill | `skill/SKILL.md` | 模型的操作手册。setup 时通过 `ctx.skills.register()` 注册，与用户自己的 skill 同权 |
| tool | `Tool.ts` | `computer_use` 工具：模型动桌面的**唯一入口**。一次调用 = 一批步骤 = 一次用户确认；注册时声明 `skill: 'computer-use'`，**读过 skill 之后才出现在工具列表里** |
| runtime | `runtime/scripts/desktop.mjs` + `runtime/src/helper.m` | 零 npm 依赖；CLI 与常驻模式（`desktop.mjs serve` → `helper serve`）；AX 快照/元素树与 CGEvent 键鼠都在 ObjC helper 里，首次用到时 clang 编译一次 |
| 运行条件 | `plugin.json` 的 `desktop.checks` | 只声明 id；状态由桌面端探测，显示在配置页的插件详情里，可一键跳到系统设置 |

## 常驻运行时与元素快照（v2）

- `computer_use` 工具为每个插件实例复用**一个常驻进程** `node desktop.mjs serve`（JSON lines 协议：`commands` / `step` / `dispose`），
  它内部再常驻一个 `helper serve`。同一批多步、跨调用都**不再每次启动 node + helper**（热态单步 0.3–2ms）；
  闲置 30 分钟、插件释放或父进程退出时自动结束；取消/超时会杀掉整个进程组，下次调用自动重启。
- `tree <app>` 返回**紧凑快照**：每行 `@id Role "标签" = "值" [disabled] [focused] [editable] [press] {额外动作}`，
  缩进表示层级。`@id` 在这次运行时进程里递增分配、**跨快照稳定**：同一元素在后续快照里保留原 id，新元素拿新 id，
  移除的 id 作废。再次 `tree` 默认只返回 **diff**：`+` 新增、`~` 变化、`removed:` 移除（未列出=未变）；
  `--full` 重新输出完整树并重新编号；`--window N` 只看一个窗口；`--coords` 附带中心点/尺寸；
  默认上限 200 节点 / 20 层（`--limit`/`--depth` 可调，最高 5000），输出另有约 10800 字符预算（按整行截断）；被截断时不做 diff 并明确标注。
- 操作按 `@id` 走（也兼容按名字查询）：`tap`（AXPress）、`act`（任意 AX 动作）、`setval`、`focus-el`（只设 AX 焦点，
  不切前台）、`click-el`（默认后台窗口定向点击，`--foreground` 才走系统点击）、`read-el` / `text <app> @id`。
  `@id` 不在当前快照或元素已失效时报 `STALE_SNAPSHOT`，提示重新 `tree`。
- 截图（`shot` / `winshot` / `highlight`）仍写 PNG 文件，同时**直接把图片作为图片块附在工具结果里**
  （经 `prepareImageForApi` 缩放到模型可用尺寸；每次最多 4 张，超出或超限只留路径与说明，需要时 `read_image`）。

## 后台优先与安全保护

- **打扰等级**：后台 AX（L4：`tap`/`act`/`setval`/`focus-el`/`click-el`）→ 后台定向输入（L3：
  `type`/`paste`/`key`/`press`/`click` 等带 `--app <app>`，事件只发给目标 pid 并带窗口编号，不移动系统指针、
  不切前台；部分 Electron/画布 app 可能不认，需读回验证）→ 聚焦（L2：`focus`/`launch`）→ 系统键鼠（L1）。
- **不跟用户抢**：输入类命令（L1/L2/L3 与 `click-el --foreground`）执行前会检查用户是否还在用键鼠
  （`CGEventSourceSecondsSinceLastEventType`）。刚点完确认卡或用户正在操作时先等安静期（系统键鼠 0.5s/最多 2s，
  后台定向 0.35s/最多 1s），等不到就返回 `USER_ACTIVE`（退出码 7）且**不发任何输入**；同一批 4 秒内复用一次检查。
  锁屏时（`CGSSessionScreenIsLocked`）读写一律拒绝，返回 `SESSION_LOCKED`（退出码 8）。
- **后台定向输入实现**：`type` 按 UTF-16 分块（24 单元）发 Unicode 事件；`click --app` / `click-el` 构造带
  `kCGMouseEventWindowUnderMousePointer` / `...ThatCanHandleThisEvent` 窗口编号的 mouse down/up 后 `CGEventPostToPid`；
  键盘/组合键同样走 `CGEventPostToPid`。目标点不在该 app 可见窗口内时报 `WINDOW_NOT_FOUND`。
  `paste` 在用剪贴板前读取旧文本，结束后若剪贴板仍是刚粘贴的内容就恢复旧文本。

## 确认与门禁

工具是**按需出现**的：`computer_use` 注册时声明由 `computer-use` 这条 skill 打开，会话里没读过
skill 时它不进工具列表，所以每轮请求只带一行 skill 索引，而不是一整套桌面自动化工具定义。模型
读一次 skill（索引一直在 system prompt 里），工具就从下一次迭代起可用；加载状态只记在会话内存里，
恢复会话后重读一次即可。

写命令（`tap` `act` `click-el` `focus-el` `setval` `move` `click` `dclick` `rclick` `drag` `scroll`
`type` `paste` `key` `press` `focus` `launch` `clip`）会改用户的界面状态、鼠标、键盘、焦点或剪贴板，所以：

1. `computer_use` 工具先弹一张 dock 确认卡（目标 + 逐条人话步骤 + 打扰等级说明），用户点「允许」才继续；
   点「不要执行」/取消/超时则一步都不跑。
2. 当一批写步骤都指向**同一个非敏感 App**（app 级命令的第一参数，或 `type --app <app>` 等定向命令）时，
   卡上额外提供 **「本次会话允许 X」**（进程内记住，关会话失效）与 **「始终允许 X」**
   （写入插件设置 `trustedApps`，删掉对应行即可撤销）。敏感 App（密码管理器、钥匙串、系统设置/密码等）
   永远不会被记住，即使名字写在设置里也重新询问；包含无 App 目标/多 App 的批次不提供记住选项。
   后续命中会话/始终授权时跳过确认卡，但工具仍写一次性许可文件，并在结果里标 `approvedBy`。
3. 允许之后工具写一份**一次性许可文件**（内容是这次批准的具体命令，每条只能消费一次，2 分钟过期），
   经请求参数交给常驻运行时的每一步；`desktop.mjs` 的 `guardWriteCommand()` 校验——没有覆盖这条命令的
   未消费许可就退出码 6 并给出「改用 computer_use」的提示，所以模型绕过工具直接 shell 调这些命令会失败。
4. 一步失败即停，后面的步骤不执行；审批阶段被取消/超时/拒绝时不创建许可、不启动任何命令。

只读命令（`apps` `front` `screens` `size` `pos` `tree`/`els` `find` `read-el` `text` `wait-el` `windows`
`winlist` `webtext` `enable-ax` `shot` `winshot` `highlight` `find-app` `session-state` `check`）不问，直接执行。

许可文件不是安全边界（模型理论上能自己造一个），它解决的是**误用**：让「没问过用户就动手」变成一条
立刻失败的路径。真正的边界仍然是用户在 Mac 上授予的辅助功能 / 屏幕录制权限。

## 多显示器

`screens` 是唯一事实来源：每块屏的 index / id / 是否主屏 / 是否为前台窗口所在屏 / 全局逻辑点 bounds /
真实像素与 scale。截图默认**每块屏各截一张**（第一张是前台窗口所在屏，其余加 `-d<index+1>` 后缀），
`--display <n|id>` 只截一块屏，`winshot <path> <app>` 按窗口截。坐标是跨屏的全局逻辑点（副屏在主屏
左边时 x 为负），所以 `move` / `click` / `drag` / `--app` 定向点击可以直接指向任意一块屏。

## 为什么 runtime 要落盘

`mica build` 把官方插件编译进单二进制，运行时没有插件目录可读。而 skill 正文里必须给出
**真实可执行的绝对路径**，helper 也需要稳定的编译产物位置。所以：

1. `scripts/generate-computer-use-sources.mjs` 把 `runtime/**` 内嵌成 `runtimeSources.ts`，
   `index.test.ts` 断言内嵌内容与源文件同步；
2. setup 把内嵌内容写到 `$MICA_HOME/computer-use/`（内容没变就不写——helper 的编译缓存
   按源码 mtime 判断，每次重写会让每次启动都重新编译）；
3. 用落盘路径替换 SKILL.md 里的 `{{RUNTIME_DIR}}`，再注册 skill。

改了 `runtime/` 下任何文件都要重新生成：

```bash
bun run scripts/generate-computer-use-sources.mjs
```

`plugin.json` 增加了 `requires: ["settings"]`，用 `settings.trustedApps`（textarea，一行一个 App 名）
保存「始终允许」名单。

## 为什么它只在桌面端可用

清单声明了 `requires: ["skills", "tools", "desktop", "settings"]`。`desktop` 是 desktop 宿主特有的能力面：
desktop 运行时 spawn `mica app-server` 时注入 `MICA_PLUGIN_DESKTOP_HOST=1`，app-server 才把
`ctx.desktop` 交给插件。CLI / TUI / `mica exec` 里没有这个能力，整插件在注册阶段被跳过
（原因写进 `plugin-status.json`），而不是装载成功却什么都做不了。

写操作还额外依赖能向用户提问的宿主（`ctx.ask`，同样只有桌面端提供）：没有它时工具照常注册，
只读命令可用，写命令直接拒绝并说明原因——**不做「问不到人就直接执行」的降级**。

## 页面上的三个检查项

`accessibility` / `screen-recording` / `command-line-tools` 来自 `mica-plugin` 的
`DESKTOP_CHECKS` 目录——那是宿主与插件共用的单一事实来源：

- 插件只声明"我需要哪几项"，不描述状态、不拼系统设置 URL；
- 桌面端主进程负责探测（TCC 状态属于有 app 身份的那个进程，运行时进程拿不到）与跳转；
- 新增一项检查 = 在 `DESKTOP_CHECKS` 登记 + 主进程实现探测器，插件侧不用改代码。

## 环境要求

- macOS（其它平台下插件只上报一条 warn，不注册 skill）；
- Xcode Command Line Tools（`xcode-select --install`）：helper 需要 clang 编译一次；
- 辅助功能 + 屏幕录制权限授予 **运行 Mica 桌面端的那个 app**，改完要重启它。

## 命令执行边界

工具到常驻运行时的请求（每步一个 `step`，首步带 `batchStart` 触发 `begin-batch` 重置安静期检查）限时 2 分钟，
`commands` 发现限时 20 秒；中止、超时或运行时退出会终止整个进程组（含 helper）并等待退出，后续步骤不再执行；
批准许可在批次结束时统一删除。常驻模式单步 stdout 上限仍按 1 MiB 量级控制，工具结果正文超过 12000 字符会截断
（截图另走图片块）。鼠标移动在一次 helper 调用内读取原位置、移动并校验位置；坐标、持续时间与等待超时在调用
native 工具前校验；组合键的每一段都确认合法后才发出任何键盘事件，空段（如 `cmd++a`）直接报错。
`--app` 定向输入只支持 `type` / `key` / `chord`(press 组合键) / `click`（dclick/rclick 由 desktop.mjs 映射到 click），
其他命令带 `--app` 会明确报错。

## 验证

```bash
bun run test -- plugins/computer-use
bun run typecheck
node $MICA_HOME/computer-use/scripts/desktop.mjs check
```

平台、运行时落盘、工具能力和 skill 注册分别使用 dependency:platform / dependency:runtime / dependency:tools / skill 健康 key；只完成运行时物化或注册 skill 不代表 TCC 或实际桌面链路验收。
单元测试覆盖：Tool 的审批/记住授权/敏感 App/常驻协议/取消/超时/截图图片块；runtime 的参数校验、许可消费、
多屏截图与后台定向输入参数；native 组合键校验（clang 可用时编译真实 helper 片段）；helper 的 `tree`/diff/`@id`/锁定与安静期
需在真实 mac 上以只读命令或隔离 app 验证（`@id` 与 diff 可在 Safari 起始页只读复现）。
