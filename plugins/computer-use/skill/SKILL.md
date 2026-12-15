---
name: computer-use
description: 用 Node + Objective-C helper 在本地操作 macOS 桌面 —— 元素树快照（稳定 @id 与 diff）、按 @id 后台点击/执行动作、CGEvent 键鼠与后台定向输入、截图直接附在工具结果里，还能按控件名字点击、读界面文本、驱动浏览器网页。纯本地实现（CGEvent + AX，无 npm 依赖），不依赖任何云服务或外部 app。
when_to_use: Use only when the user asks for something on this Mac's desktop in the current turn — e.g. "在这个位置上点一下", "帮我按 cmd+s", "把这段字打进去", "截个图看看", "拖动这个窗口", "点一下那个按钮", "读一下界面上的文字", "帮我在浏览器里点开/填表单/读页面内容", "自动点一系列坐标". 不要自作主张调用它（查资料、看日志、验证自己改的东西都不算用户的请求）；文件、shell 或 web_fetch 能答的事不要用它。
argument_hint: [要做的键鼠/截图/元素树操作]
---

# computer-use

在 macOS 上做桌面自动化的本地方案：**一个 Objective-C helper（AX 元素树 + CGEvent 键鼠）+ 系统 `screencapture`**，
外面套一层纯 Node 的 CLI。**不需要 `npm install`，不需要任何 App，也不依赖云服务。**

> 核心循环：**`tree` 拿带 `@id` 的紧凑快照 → 用 `@id` 操作 → 再 `tree` 只看 diff**。
> **优先后台与低打扰方式：AX（L4）> 窗口定向输入（L3）> 聚焦/前台（L2）> 系统键鼠（L1）。**

## 怎么动手（先读这一段）

两类命令，走两条路：

| 类别 | 有哪些 | 怎么调 |
| --- | --- | --- |
| **只读** | `apps` `front` `screens` `size` `pos` `tree`/`els` `find` `read-el` `text` `wait-el` `windows` `winlist` `webtext` `enable-ax` `shot` `winshot` `highlight` `find-app` `session-state` `check` | shell 直接跑 `$D <命令>` |
| **写** | `tap` `act` `setval` `focus-el` `click-el` `move` `click` `dclick` `rclick` `drag` `scroll` `type` `paste` `key` `press` `focus` `launch` `clip` | **只能**经 `computer_use` 工具 |

写命令会改界面状态、鼠标、键盘、焦点或剪贴板，所以桌面端会在执行前弹一张确认卡：用户点「允许」才跑，
点「不要执行」、取消或超时就一步都不执行。**直接用 shell 调这些命令会被拒绝（退出码 6）**——那不是权限坏了，
是提醒你换成工具。`computer_use` 工具**在你读过本 skill 之后才出现在工具列表里**（会话里读一次就一直有）。

```jsonc
// computer_use 的一次调用 = 一个操作 = 一次确认（最多 20 步，遇到第一步失败就停）
{
  "goal": "在计算器里算 123×456",          // 用户看到的标题，一句话说清要做什么
  "commands": [
    { "cmd": "tree", "args": ["Calculator"] },              // 只读：拿带 @id 的快照（也可在 tool 外直接跑）
    { "cmd": "tap",  "args": ["Calculator", "@12"] },       // 写：按 @id 后台 AXPress
    { "cmd": "tap",  "args": ["Calculator", "@13"] },
    { "cmd": "tap",  "args": ["Calculator", "@19"] },
    { "cmd": "tree", "args": ["Calculator"] }               // 只读：同批里再读只回 diff，直接验结果
  ]
}
```

规则：

- **先快照再操作**：`tree <app>` 输出紧凑的编号树（`@1`、`@2`…）。同一次会话里 `@id` **跨命令、跨快照稳定**：
  同一元素在后续快照里保留原 id，新元素拿新 id，移除的 id 作废。再跑一次 `tree` 默认只返回变化：
  `+` 新增、`~` 变化、`-` 移除（`removed: @12 @13`），未列出的节点未变；`--full` 重新输出完整树（并重新编号）。
  `@id` 失效/来自旧快照会报 `STALE_SNAPSHOT`——重新 `tree` 就好，不要猜。
- **改界面用 `@id`**：`tap <app> @12`（AXPress）、`act <app> @12 AXShowMenu`（任意 AX 动作）、
  `click-el <app> @12`（点元素中心；**默认后台窗口定向投递**，不移动鼠标不抢焦点；加 `--foreground` 才是系统点击）、
  `focus-el <app> @12`（把 AX 焦点设到元素上，不切前台）、`setval <app> @12 "文本"`。按名字查询也还支持，但 `@id` 更稳更快。
- **一个操作用一次调用**：把「操作 → 验证」放进同一个 `commands`（`tree` diff、`wait-el`、`text`、`read-el` 都是只读，
  可以放进同一批），用户只被打断一次。每步真实执行，遇到第一步失败就停下并报出退出码，后面的步骤不再执行。
- **别把整轮任务塞进去**：最多 20 步；需要看中间结果再决定下一步时，先跑一批只读命令（不需要确认），
  想清楚再发下一批写命令。**失败不重试**：`tap` 没命中、`type` 打不进去，先读回状态（`tree` / `text` / `webtext`）再改方案。
- **一次许可只够这一批**：用户在卡上批准的是这几条具体命令，不能拿它去跑别的命令或再来一遍。

### 打扰等级（能用低的就别用高的）

| 等级 | 做什么 | 命令 | 影响 |
| --- | --- | --- | --- |
| **L4 后台 AX** | 按 @id 触发控件 / 执行动作 / 设焦点 / 点元素（默认窗口定向） | `tap` `act` `setval` `focus-el` `click-el`（不带 `--foreground`） | 不改系统鼠标、不抢前台 |
| **L3 后台定向输入** | 向指定 app 的 pid 定向发键盘/点击/粘贴 | `type` `paste` `key` `press`（组合键）`click`/`dclick`/`rclick` **带 `--app <app>`** | 不移动指针、不切前台；部分 app（尤其 Electron / 画布）可能不认，**必须读回验证** |
| **L2 聚焦 / 前台** | 激活 app 到前台（会抢焦点，先等用户安静） | `focus <app>`、`launch <app>` | 抢焦点 / 打断用户 |
| **L1 系统键鼠** | 真实光标与 HID 事件：移动、拖拽、滚轮、前台打字/快捷键/点击 | `move` `drag` `scroll`，不带 `--app` 的 `type`/`paste`/`key`/`press`/`click`，`click-el --foreground` | 真实占用鼠标键盘，最打扰用户 |

优先级：先看 `tree` 能不能按 `@id` 完成（L4）；输入文本优先 `type --app <app>` 或 `tap @输入框` 后 `type --app`（L3）；
只有 L3 不生效、需要拖拽/真实悬停、或自绘 UI 没 AX 节点时，才 `focus` + L1。**不要无脑 `focus`**。

### 截图直接返回图片

`shot` / `winshot` / `highlight` 除了写 PNG 文件，运行时会把这些图片**直接附在 `computer_use` 的工具结果里**
（超过 4 张或超限的只留路径，可用 `read_image` 读）。所以看屏幕只需一次调用，不用再 `read_image` 一轮。
默认优先 **`winshot <path> <app|windowId>`**（只截目标窗口，少噪声、少 token）或 `shot <path> --display <n>`
（只截一块屏）；不带参数的 `shot` 会截**每块屏各一张**（第一张是前台窗口所在屏）。

## 构建与运行

`{{RUNTIME_DIR}}` 是运行时目录，里面有 `src/helper.m`、`scripts/desktop.mjs`，以及编译产物 `bin/helper`。

```bash
D="node {{RUNTIME_DIR}}/scripts/desktop.mjs"
$D check          # 先自检：权限 + clang
```

- **helper 首次使用时自动编译**（源码比二进制新也会重编译），只需要 Xcode Command Line Tools 里的 `clang`。
  手动编译：`clang -O2 -framework ApplicationServices -framework CoreGraphics -framework Foundation src/helper.m -o bin/helper`
- `check` 会报告：辅助功能 / 屏幕录制权限、`xcode-select -p`、`clang --version`、平台。缺 CLT 时提示 `xcode-select --install`。
- 运行时目录可以用环境变量 `MICA_COMPUTER_USE_DIR` 覆盖。
- helper 用 **Objective-C** 写：本机 `swiftc` 已损坏（编译器比 SDK 新，`import Foundation` 都编译不过），**不要**改成 Swift。
- `computer_use` 工具运行时会启动一个**常驻进程**（`node desktop.mjs serve`，内部常驻 `helper serve`）：
  元素快照与 `@id` 就保存在这个 helper 进程里，多步之间不用重复启动进程（热态单步约 1–5ms；只有第一次 `tree`
  需要遍历 AX）。运行时闲置 30 分钟或被插件释放时自动退出；异常/超时后工具会杀掉进程组并自动重启（`@id` 会重置）。

## 系统权限（必须，否则静默失效）

系统设置 → 隐私与安全性 → 打开 **辅助功能** 与 **屏幕录制** → 勾选**运行 Mica 的那个 app**（`mica-code-app` 等）。
**改完权限要重启那个 app。**

- 没有**辅助功能**：AX 命令直接报错，`move`/`click` 等事件会被系统静默丢弃（`move` 已经带读回校验，会明确报 `MOVE FAILED`）
- 没有**屏幕录制**：`shot` 产出的是桌面壁纸，不是窗口内容

**权限没开时，先让用户在桌面端的 Computer Use 页面里处理**：那个页面能一键跳到系统设置对应项并刷新状态，
比让用户自己找路径可靠得多。开完权限再 `$D check` 确认。

## 确认卡与记住授权

写操作的确认卡会列出逐条人话步骤，并标明这批操作属于「只走后台 AX / 窗口定向」还是「会占用系统键鼠/焦点」、
是否改剪贴板。**当这批写步骤都指向同一个非敏感 App** 时（app 级命令的第一参数，或 `type --app <app>` 等定向命令），
卡上会多两个选项：

- **本次会话允许「X」**：这个会话里之后操作 X 不再弹卡（进程内记住，关掉会话即失效）；
- **始终允许「X」**：写入插件设置 `Settings → Plugins → Computer Use → 始终允许的 App`（一行一个名字），
  以后所有会话都跳过确认；**删掉设置里对应行即可撤销**。

敏感 App（密码管理器、钥匙串访问、系统设置/密码等）**永远每次询问**，即使名字被写进名单也不会自动放行。
没有指定 App 的系统级键鼠步骤、剪贴板、涉及多个 App 的批次不提供记住授权——想少被打扰就把操作收窄到单个 App 的
@id 操作或 `--app` 定向输入。许可文件仍是一次性的：每条命令只能消费一次，2 分钟过期。

## 安全保护（遇到这些不是 bug）

- `USER_ACTIVE`（退出码 7）：输入类命令发现**用户最近还在用键鼠**，会先等一小段安静期（系统键鼠最多等 2s，
  后台定向最多 1s），还静不下来就**一步都不发**并报错。等用户停手再重试，或先问用户要不要继续——不要循环硬试。
- `SESSION_LOCKED`（退出码 8）：屏幕锁定期间一律拒绝操作（读写都拒绝，`check`/`session-state` 除外）。让用户解锁。
- 同批里只有第一波输入命令会等安静期（4 秒内复用检查结果），不会让多步批次每步空等。

## 用哪个：AX / 后台定向 / 坐标

| 场景 | 用什么 | 为什么 |
| --- | --- | --- |
| 按名字/@id 点按钮、开关、链接 | `tap <app> @id`（AXPress） | **不抢焦点**、不怕窗口移动、不用算坐标 |
| 打开菜单 / 确认 / 取消等非默认动作 | `actions` 在 `tree` 里以 `{AXShowMenu}` 标出 → `act` | 坐标点菜单栏容易点歪，菜单展开即收 |
| 读界面文字/状态 | `tree` / `text` / `read-el` / `find` | 免 OCR，直接拿 AX 值 |
| **读网页内容** | `webtext` | 免截图、免 OCR，按文档顺序出文本 |
| 文本输入（含网页表单） | `tap`/`focus-el` 输入框 → `type --app <app>` 或 L1 `type` / `paste` | 很多控件不认 `setval` 的提交；后台定向不行再退回前台 |
| 不需要聚焦的点按（按钮/行/链接） | `click-el <app> @id`（后台窗口定向） | 不移动系统指针；Web/自绘控件不认 AXPress 时比系统点击轻 |
| 拖动、画布、游戏、自绘 UI | `move`/`click`/`drag`（L1） | 这些没有可用元素树 |
| 纯截图 | `winshot <path> <app>` / `shot <path> --display N` | 最快；结果里直接附图片 |

## 命令

```bash
D="node {{RUNTIME_DIR}}/scripts/desktop.mjs"
$D help        # 完整列表
```

### AX 快照与操作（首选）

```bash
$D apps                              # 列出有窗口的 app
$D front                             # 当前前台 app
$D windows <app>                     # AX 窗口列表：[index] 标题 尺寸 @x,y（--window N 用这个 index）
$D winlist <app>                     # 可见窗口的 CGWindowID（winshot 用）
$D tree <app> [--window N] [--limit N] [--depth N] [--coords] [--menus] [--full]
                                     # 紧凑快照：@id + 角色 + 标签/值/状态/关键动作；再次调用默认只回 diff
$D els <app> [--json]                # tree 别名；--json 输出旧版逐节点 JSON（脚本/兼容用）
$D find <app> <query>                # 找元素（流式遍历，不受树上限约束；返回 JSON 含坐标）
$D read-el <app> <@id|query>         # 读某个元素的 role/title/value
$D text <app> [@id|query]            # 读元素文本值（验证结果用；@id 走快照）
$D wait-el <app> <query> [ms]        # 等元素出现（默认 10s）—— 替代死等 sleep
$D webtext <app>                     # 网页区域纯文本（浏览器任务）
$D enable-ax <app>                   # 运行时开启 Chrome/Electron 网页可访问性
$D find-app <query>                  # 在已安装的 app 里按名字找（返回名称/路径）
$D session-state                     # 屏幕是否锁定
```

`<app>` 接受本地化名（计算器）、英文可执行名（Calculator）、或 pid。
`tree` 的节点一行一个：

```
[snapshot #1] Calculator pid=123 windows=1 nodes=18 (full)
@1 Window "计算器" {AXRaise}
  @2 Button "AC"
  @3 StaticText = "0"
  @4 Button "1" ...
```

变化后再 `tree`：

```
[snapshot #2] Calculator pid=123 windows=1 nodes=19 diff vs #1: +1 ~1 -1 (=17 unchanged)
  ~@3 StaticText = "5"
  +@19 Button "7"
removed: @18
```

- `@id` 在本次运行时进程里全局递增、跨快照稳定；**只有最新快照里还在的 id 才可用**（`--full` 会重新编号）。
- 默认紧凑树上限 **200 节点 / 深度 20**（`--limit` / `--depth` 调大，最高 5000），并有约 10800 字符输出预算（按整行截断，不会把一行截半）。**被截断时本次不做 diff**
  （避免截断边界变化造成假 diff），输出里会写明 `(truncated)` 与 note；大页面用 `--window N` 或 `--limit` 收窄，
  或者用 `find` / `webtext` 流式读取（不受此限）。
- `--coords` 在每行末尾附中心点与尺寸（`@x,y WxH`，逻辑点），用于需要坐标兜底时；`--menus` 把菜单栏也纳入快照。
- 写命令必须经 `computer_use` 工具执行（见上文「怎么动手」）；只读命令 shell 直接跑。

```bash
# 动作示例（都在 computer_use 的 commands 数组里）
{ "cmd": "tap", "args": ["Calculator", "@12"] }
{ "cmd": "act", "args": ["Calculator", "@4", "AXShowMenu"] }
{ "cmd": "click-el", "args": ["Safari", "@37"] }              # 默认后台窗口定向
{ "cmd": "click-el", "args": ["Safari", "@37", "--foreground"] }
{ "cmd": "focus-el", "args": ["Safari", "@21"] }              # AX 焦点，不切前台
{ "cmd": "setval", "args": ["Calculator", "@3", "123"] }
```

### 坐标级键鼠与后台定向输入（兜底）

```bash
$D size / pos                        # 主屏逻辑尺寸（同时报真实物理像素）/ 当前鼠标位置
$D shot <path> [x,y,w,h]             # 截图（PNG）：给区域就截区域；多屏默认「前台窗口所在屏 + 其余各屏」
$D shot <path> --display <n|id>      # 只截某一块屏（n 是 screens 里的 index）
$D shot <path> --all                 # 每块屏各一张（第一张用给的路径，其余加 -d<index+1>）
$D winshot <path> <windowId|app>     # 截单个窗口（给 app 名就取它最靠前的可见窗口，--index 换下一个）
$D move <x> <y>                      # L1：移动（移动后读回校验，失败退出码 4）
$D click [x y] [--app <app>]         # L1 / 带 --app 是 L3 后台定向点击（不移动指针）
$D dclick [x y] / rclick [x y]       # 双击 / 右键（同样支持 --app）
$D drag <x1> <y1> <x2> <y2> [ms]     # L1：拖拽，默认 300ms，带中间态拖拽事件
$D scroll <up|down|left|right> [n]   # L1：滚轮（也接受 scroll <dy> [dx]）
$D type [--app <app>] <text>         # 整串打字（任意 Unicode；分块发送避免长文本丢字；--app 走后定向）
$D paste [--app <app>] <text>        # 剪贴板 + Cmd+V（长文本/CJK/Electron 更稳；结束后尽量恢复原剪贴板）
$D key [--app <app>] <name>          # 单键：enter tab esc space up down f1..f12 cmd shift ...
$D press [--app <app>] <mod+key>     # 组合键：cmd+s、shift+cmd+4、ctrl+alt+delete
$D focus <app> / launch <app> / wait <ms>
$D highlight <x> <y> <w> <h>         # 把该区域截成临时 PNG（坐标校对用，不画浮动窗口）
$D clip <text>                       # 只写剪贴板
```

- `type --app <app>` / `paste --app` / `key --app` / `press --app` / `click --app` 是 **L3 后台定向**：
  事件只发给该 app 的 pid（点击还带窗口编号字段），**不移动系统指针、不切换前台**。很多 AppKit 窗口吃这套；
  但不是所有（Electron/Chromium 网页内容、画布、焦点控件）都认——**做完必须 `tree` diff 或 `text` 读回验证**；
  不行再退回 `focus` + L1（`type`/`click` 不带 `--app`，或 `click-el --foreground`）。
- 没有坐标含义的 `click`/`dclick`/`rclick`（不带 x y）点的是当前鼠标位置；带 `--app` 时要求该位置落在目标 app 的窗口里，
  否则报 `WINDOW_NOT_FOUND`。`click-el` 用元素中心算坐标，同样受这个限制。
- 所有 `--app` 都要求目标 app 已在运行（先 `apps` 或 `launch`）。
- `paste` 会尽量把原剪贴板文本放回去（期间被别的程序改写就不动）；原剪贴板是图片/富文本时只可能恢复文本部分。

## 多显示器（用户可能有两块屏，别假设只有一块）

`$D screens` 是唯一的事实来源：每块屏的 index / id / 是否主屏 / 是否为前台窗口所在屏 / 全局逻辑点 bounds /
真实像素与 scale。截图默认**每块屏各截一张**（第一张是前台窗口所在屏，其余加 `-d<index+1>` 后缀），
`--display <n|id>` 只截一块屏，`winshot <path> <app>` 按窗口截。坐标是跨屏的全局逻辑点（副屏在主屏
左边时 x 为负），所以 `move` / `click` / `drag` / `--app` 点击都可以直接指向任意一块屏。

- 只想看一块屏：`shot <path> --display 1`；只要窗口：`winshot <path> <app>`（按 CGWindowID 截，窗口跨屏、
  被别的窗口挡住都不影响）。
- `pixelWidth/pixelHeight` 是这块屏的真实像素（Retina 通常是逻辑点的 2 倍），`scale` 就是倍数。
  **坐标用点，截图像素不是坐标**，换算时除以 `scale`。
- `front` 只是「窗口列表里第一个正常窗口的落屏」的近似：多窗口 / 多屏时它不等于「键盘焦点所在」，需要
  确定就用 `focus <app>` 显式激活。

## 浏览器任务（实测可用）

浏览器会把网页 DOM 投影进 AX 树，所以**整个页面都是元素树**：
按链接文字/@id 点击、按按钮名提交、按文档顺序读正文——不需要截图，也不需要 OCR。

### 关键前提：Chrome 要先开启可访问性

**Safari 开箱即用**；**Chrome / Electron 默认关闭渲染器可访问性**，
此时元素树里只有浏览器工具栏（约 60 个节点），看不到任何网页内容。

```bash
$D enable-ax "Google Chrome"        # 运行时开启，免重启、免启动参数
$D tree "Google Chrome" | grep -c WebArea   # 确认已生效（紧凑树里 WebArea 角色名去掉了 AX 前缀）
```

`enable-ax` 的实现要点（改动时注意）：设置私有属性 `AXManualAccessibility` /
`AXEnhancedUserInterface` 时 `AXUIElementSetAttributeValue` **会返回 -25205/-25208（未支持）**，
**但 Chromium 已经因此打开了可访问性**——所以**不能只看返回码**，
必须重新枚举元素确认 `AXWebArea` 是否真的出现（helper 内部就是这么判定的）。
另一个办法是启动时加 `--force-renderer-accessibility`，但那样无法接入**用户已经开着的** Chrome。

### 套路

只读的步骤（等页面进树、读文本）shell 直接跑；点击与打字放进同一个 `computer_use` 调用。

```bash
D="node {{RUNTIME_DIR}}/scripts/desktop.mjs"

# 1) 打开页面（open -a 比 AppleScript 可靠）
open -a Safari "http://127.0.0.1:8899/"
$D wait-el Safari AXWebArea 8000         # 等网页内容进树，而不是 sleep
$D tree Safari --window 0 --limit 300    # 看页面节点与 @id
```

```jsonc
// 2) 点链接 / 填表单：一次调用，用户确认一次
{
  "goal": "在 Safari 里填搜索框并提交",
  "commands": [
    { "cmd": "focus", "args": ["Safari"] },
    { "cmd": "tap", "args": ["Safari", "@21"] },          // 搜索框 @id
    { "cmd": "type", "args": ["hello", "--app", "Safari"] }, // 后台定向输入；不生效就改不带 --app
    { "cmd": "tap", "args": ["Safari", "@25"] },          // 提交按钮
    { "cmd": "wait-el", "args": ["Safari", "个结果", "10000"] },
    { "cmd": "webtext", "args": ["Safari"] }              // 读回显验证
  ]
}
```

浏览器任务里**不要**用 AppleScript 读 URL（见陷阱 13），地址栏本身就是 AX 元素。

## 关键陷阱（都是实测踩出来的）

1. **点任何东西之前先确认没有模态弹窗**
   一个系统错误弹窗会把**所有**输入吃掉、`focus` 也失效，表现为「命令都成功但什么也没发生」。
   排查：`$D winshot /tmp/x.png <app>` 看一眼，或 `$D front` 发现前台不对。模态弹窗可能属于**别的进程**，
   杀掉你以为的元凶（如系统设置）也不一定消失——用 `Return` / `Esc` 试，或直接点它的按钮。

2. **`focus` 是先决条件（只对 L1 系统键鼠；先试 L4/L3）**
   `type`/`key`/`press`/`click` 不带 `--app` 时发给**当前前台 app**，先 `$D focus <app>`（必要时再点一下输入框）再操作。
   `focus` 本身就是写命令（会抢焦点），所以它和后面的打字要放进同一个 `computer_use` 批次里。
   `tap` 不需要；`focus-el`、`click-el`（默认）、`type --app` 等后台方式也不需要，**优先用它们**。
   注意：点击非前台 app 时第一次点击只是激活窗口；Electron 类应用激活后输入焦点也可能还没进输入框，
   这时先 `tap`/`focus-el` 那个输入框再输入。

3. **`type` 打不进去时先确认「输入焦点在输入框里」**
   `type` 是整串发出的 Unicode 事件（长文本自动分块，每块 24 个 UTF-16 单元），
   但如果目标 app 的当前窗口没有活动的文本输入控件，事件会被丢掉（命令仍然返回成功）。
   稳妥做法：`tap <app> @输入框` 或 `focus-el` 聚焦 → 输入 → **`tree` diff / `text` 读回校验**。
   长文本、含 emoji 的文本、富文本优先用 `paste`（剪贴板 + Cmd+V），失败时它会退回 `type`。
   `type --app` 是后台定向事件：**做完必须验证**；不生效就 `focus` + L1。

4. **AX `setval` 会写进值，但不一定触发「提交」**
   实测：TextEdit 正文能写进去；**Finder 的行内改名框**、**Safari/Chrome 网页表单**都不认它
   （会报成功、但读回是空）。结论：**文本输入一律用 `type`/`paste`**（先 `tap`/`focus-el` 元素拿焦点），
   `setval` 只用于确实读 value 的控件，并且**写完必须读回校验**。

5. **`@id` 只属于当前运行时的最新快照**
   `STALE_SNAPSHOT` = id 不在快照里或元素已失效（界面变了、窗口关了、运行时重启过、`--full` 重新编号了）。
   重新 `tree <app>` 拿新 id，不要拿旧 id 反复试。diff 输出里的 `removed:` 也说明这些 id 已作废。

6. **截断的树不 diff**
   默认紧凑树 200 节点 / 20 层，另有约 10800 字符预算。命中任一上限时会标 `(truncated)` 并每次返回完整前 N 个节点（不返回 diff），
   避免截断边界变化造成假变化。大页面先 `--window N` 缩小范围、`--limit` 调大，或用 `find` / `webtext`。

7. **改 Chrome 的网页内容前必须先 `enable-ax`**（见上），否则只会看到工具栏。

8. **标签常在 `desc` 而不是 `title`**
   计算器按钮 `title` 是空的、标签在 `desc`（'乘'、'等于'）。本 skill 的匹配和紧凑树都覆盖 title/desc/value/role。

9. **Retina 2x：截图是物理像素，坐标是逻辑点**
   `size` / `screens` 同时给出逻辑尺寸与真实物理像素（例如逻辑 1512×982 / 物理 3024×1964，`scale=2`）。
   `move`/`click`/`drag` 用的是**逻辑点**。**不要把截图像素直接当坐标用**——
   先换算（除以 `scale`），或按逻辑尺寸缩放截图：`sips -Z <逻辑宽> shot.png`。

10. **`key space` 单独发空格键不可靠**
    整串 `type "a b c"` 是好的；**单独发空格键**在某些 app 会丢。
    要打含空格的字符串就整串 `type`，或用 `paste`。

11. **回车用 `enter`（= Return 36）**
    `enter`/`return` 都映射到主回车；`keypadenter` 是小键盘回车（103）。对话框默认按钮、行内改名用主回车。

12. **菜单默认不参与 `tree` / `find`**
    否则「点计算器的 1」会静默点到同名菜单项。要操作菜单栏给 `tree`/`find` 加 `--menus`（或直接 `tap <app> <菜单项>`，
    匹配逻辑默认包含菜单但降权）；且**子菜单要先打开**才会进元素树（先 `tap` 菜单标题，再 `tap` 子项）。
    菜单项上的额外动作（如 `{AXShowMenu}`）可以直接 `act`。

13. **不要用 AppleScript 读浏览器 URL**
    `osascript -e 'tell application "Safari" to return URL of front document'` 实测会**挂住**。
    地址栏本身就是 AX 元素（`AXTextField` / `AXComboBox`），`$D tree Safari` 直接能读到。
    （`focus` 的兜底用 `osascript ... to activate` 是安全的，那只是激活 app。）

14. **`front` 只是「最上层窗口」的近似**
    它取 CGWindowList 里第一个 layer 0 窗口，多显示器 / 多窗口时不一定等于「当前键盘焦点所在的 app」。
    判断「键盘输入会去哪」不要只信 `front`，需要确定就用 `focus <app>` 显式激活。
    桌面元素被排除在列表外，所以只显示桌面时 `front` 可能报出别的 app。
    「内容在哪块屏」要用 `screens` 的 `front` 标记 / `frontWindow.displayIndex`，别自己猜。

15. **写 shell 脚本时：`D="node <路径>"` 必须不带引号使用**
    `"$D" webtext Safari` 会把「node /路径」当成**一个文件名**，静默失败（配上 `2>/dev/null` 极难查）。
    用 `$D webtext Safari`（不加引号）或 `D=(node "<路径>"); "${D[@]}" webtext Safari`。
    —— 这个坑真实导致过一整轮「全部 FAIL 且输出为空」的误判。

16. **`highlight` 不是闪烁高亮**
    macOS 上画浮动窗口需要 AppKit，helper 只链了 ApplicationServices/CoreGraphics/Foundation，
    所以 `highlight` 改成「把这块区域截成临时 PNG」——坐标校对看这张图最直接。

17. **写命令被拒绝（退出码 6）不是权限问题**
    那是用户还没确认这一步：改用 `computer_use` 工具，把这几步放进同一个 `commands` 数组。
    `check` 只看辅助功能 / 屏幕录制 / clang，和这个门禁无关。

18. **`USER_ACTIVE`（7）/ `SESSION_LOCKED`（8）不是故障**
    前者说明用户正在用键鼠、安静期没等到：停下来等或问，别循环重试；后者说明锁屏，让用户解锁。

## 推荐套路

先看清再说，看清不需要确认：

```bash
D="node {{RUNTIME_DIR}}/scripts/desktop.mjs"

# 1) 权限 / 前台 / 有没有挡路的弹窗 / 屏幕是怎么排的
$D check
$D front
$D screens
$D tree Calculator --window 0 --limit 200   # 看节点与 @id；不确定哪个是目标就再 find
```

要动手时把整段操作交给 `computer_use`（一次确认做完，别一步一确认）：

```jsonc
{
  "goal": "用计算器算 123×456",
  "commands": [
    { "cmd": "tap", "args": ["Calculator", "@18"] },   // 1
    { "cmd": "tap", "args": ["Calculator", "@19"] },   // 2
    { "cmd": "tap", "args": ["Calculator", "@20"] },   // 3
    { "cmd": "tap", "args": ["Calculator", "@14"] },   // 乘
    { "cmd": "tap", "args": ["Calculator", "@21"] },   // 4
    { "cmd": "tap", "args": ["Calculator", "@22"] },   // 5
    { "cmd": "tap", "args": ["Calculator", "@23"] },   // 6
    { "cmd": "tap", "args": ["Calculator", "@11"] },   // 等于
    // 同批里读回验证：tree diff 看显示值，wait-el 等结果出现
    { "cmd": "wait-el", "args": ["Calculator", "56,088", "5000"] },
    { "cmd": "tree", "args": ["Calculator"] }
  ]
}
```

需要键盘输入时（`focus` 会抢焦点，所以和打字放在同一批里）：

```jsonc
{
  "goal": "在 TextEdit 里输入一行测试文本",
  "commands": [
    { "cmd": "focus", "args": ["TextEdit"] },
    { "cmd": "tap", "args": ["TextEdit", "@4"] },                 // 先把焦点点进正文
    { "cmd": "type", "args": ["--app", "TextEdit", "Mica desktop test OK"] },
    { "cmd": "tree", "args": ["TextEdit"] }
  ]
}
```

## 真实页面 / 真实站点（与模拟页面的关键差别）

### 1. 长页面的节点上限：`tree`/`els` 有上限，`find`/`tap`/`webtext` 没有

`tree`（紧凑快照）默认 200 节点 / 20 层（加字符预算）；`els --json` 走 5000 节点 / 24 层。
**真实页面动辄上万节点**（维基百科 macOS 版本历史 > 5000），所以 dump 出来的树**可能是被截断的**，
输出里会写明 `(truncated)` 和 note，不要忽略它。

**但 `find` / `tap` / `setval` / `act` / `wait-el` / `webtext` 走流式遍历，不受这两个上限约束**：
遍历时不保留整棵树，边遍历边判定/输出，所以能命中文档最末的元素。

```bash
# 页脚元素在旧上限之外，照样能命中
$D find Safari "Cookie statement"

# 读整页正文（一次遍历，含页脚）
$D webtext Safari | tail -5
```

实测：修复前维基百科长条目只读到 2014 年的 Yosemite，**2023 Sonoma / 2024 Sequoia
以及页脚全部丢失**；改成流式遍历后整页可读。

### 2. 浏览器之间的坐标口径不同 —— 不要断言具体 y 值

同一个页脚链接：**Safari** 给的是**文档坐标**（相对整篇文档，含滚动部分，例如 `y=17444`）；
**Chrome** 给的是**视口相对坐标**（例如 `y=893`）。

所以**不要**写「元素 y 必须 > 8000」这种断言；要判断「够不够深」，
用「能不能读到页脚文本」这类内容断言。需要真实点击时优先用 `@id` 的 `tap`/`click-el`（由 helper 按当前帧算坐标），
不要自己从 tree 抄坐标。

### 3. 真实站点的控件 role 不统一

搜索框在 Bing 上是 **`AXComboBox`**（不是 `AXTextField`），匹配/校验时别写死 role。
判断输入是否成功，读回 `value` 比按 role 过滤可靠。

### 4. Electron 应用：`enable-ax` 有效，但画布内容仍然看不见

VS Code 这类 Electron 应用默认同样不暴露 UI；`enable-ax` 之后元素树从 ~12 个涨到 ~34 个并出现 `AXWebArea`。
但**编辑器主体是 canvas 绘制的（Monaco），不产生 AX 节点**——这类内容只能靠截图 + 视觉模型。
后台定向输入（`--app`）在 Electron 上更可能不被接受：先读回验证，不生效就 `focus` + L1。

### 5. 动态内容要用 `wait-el`，不要固定 sleep

真实页面的结果是异步渲染的。搜索提交后要等结果出现：

```bash
$D wait-el Safari "个结果" 10000      # 等真实结果出现，而不是 sleep 4
```

## helper 的低层接口

`bin/helper` 也可以直接用，输出**恒为 JSON**（紧凑 `tree` 除外：它输出文本，`--json` 输出 JSON），
失败时输出 `{"error": "..."}` 并返回非零码（7 = USER_ACTIVE，8 = SESSION_LOCKED）。

```bash
./bin/helper apps | frontmost | windows <app> | winlist <app> | pos | size | check
./bin/helper tree   <app> [--window N] [--depth N] [--limit N] [--full] [--coords] [--menus] [--json]
./bin/helper find   <app> <query> [--menus]
./bin/helper press  <app> <@id|query> [--menus]    # AXPress
./bin/helper act    <app> <@id|query> <AXAction>
./bin/helper read-el <app> <@id|query> | focus-el <app> <@id|query>
./bin/helper click-el <app> <@id|query> [--foreground] [--button left|right] [--count N]
./bin/helper setval <app> <@id|query> <value>
./bin/helper focus  <app> | webtext <app> | enable-ax <app> | session-state
./bin/helper wait-el <app> <q> [--timeout ms]

# 输入（CGEvent；--app / --pid 走后台定向）
./bin/helper move <x> <y> | click [x y] [--button left|right] [--count N] [--app <app>]
./bin/helper drag <x1> <y1> <x2> <y2> [--duration ms] | scroll <dy> [dx]
./bin/helper type <text> [--app <app>] | key <name> [--app <app>]
./bin/helper chord <mod+key> [--app <app>]   # press <mod+key> 也等价
./bin/helper serve                         # 常驻 JSON lines 协议（computer_use 工具内部使用）
```

- 元素 JSON 字段：`role/title/value/desc/depth/pressable/focused/settable/actions/x/y/w/h/cx/cy`。
- 紧凑 `tree` 行格式：`@id Role "标签" = "值" [disabled] [focused] [editable] [press] {额外动作}`；
  `@id` 用于 `tap`/`act`/`setval`/`click-el`/`focus-el`/`read-el`/`text`。
- `--menus` 才带菜单栏；默认不带（`tap`/`find` 的按名字匹配会降权菜单项但可用）。
- `scroll` 的符号：`dy > 0` 向上滚（内容下移），`dx > 0` 向左滚。
- `check` 输出 `{accessibility, screenRecording}`（布尔）；clang / CLT 由 `desktop.mjs check` 补。

## 实测效果（沿用旧版实机结论，macOS 26 / M 系列）

| 任务                                                       | 结果                                    |
| ---------------------------------------------------------- | --------------------------------------- |
| 计算器 `123×456`（9 次元素点击 + AX 读回）                 | **PASS，~0.9s，全程不抢焦点**           |
| Finder 新建文件夹 + 重命名                                 | PASS，约 14s（必须 `focus` + 键盘输入） |
| 截图 + AX 读屏（免 OCR）                                   | PASS，截图 226ms                        |
| 浏览器：点链接跳转 / 填表单提交 / 读表格（Safari）         | **6/6 PASS**，读页面文本 ~150ms         |
| 浏览器：同上（Chrome，需先 `enable-ax`）                   | **6/6 PASS**，读页面文本 ~180ms         |
| **真实站点**：搜索引擎输入/提交/读结果（Safari、Chrome）   | **3/3 PASS** ×2                         |
| **真实站点**：维基百科长条目整页可读（含页脚，旧上限之外） | **6/6 PASS** ×2                         |
| **真实站点**：GitHub 仓库页提取 star 数（Safari、Chrome）  | **3/3 PASS** ×2                         |
| **真实 Electron**：VS Code `enable-ax` + 树/窗口可读       | **3/3 PASS**                            |

v2 新增的常驻运行时 / `@id` / diff / 后台定向输入 / 图片回传：Safari 起始页只读实测 77 节点，
首次 `tree` 约 0.9s（含进程启动），二次 `tree` diff 约 56ms，按 `@id` 读取约 1–2ms（热态单步 0.3–2ms）。
后台定向写入（`--app` / `click-el`）按 app 支持程度不同，**以同批里的 `tree` diff / `text` 读回为准**。

结论：**能用 AX 就用 AX；需要打字/拖拽/纯截图时按打扰等级逐级降级。**
