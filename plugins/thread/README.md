# Thread

把一类反复要做的任务（比如性能优化）收成一个文件夹，选上它就知道要干什么、上次做到哪、哪些路径能改、怎样算做完。每次运行都是独立的会话，不接着上次的会话；跨运行的记忆来自 `thread.md` 和它下面自动写入的记录。

## 存储形态

Thread 只存文本。**本地模式**落在 `$MICA_HOME/threads/<id>/` 目录；**云模式**（配置了 Session Service，
`mica-server` 有 `serverUrl`）时同一份文件形状作为账号级文档存在 Session Service 的 `threads` 表里
（`GET /v1/threads`、`GET|PUT|DELETE /v1/threads/:id`，写记录带 `expectedRevision` 做 CAS，409 时重读重算），
和当前会话存到哪里是同一条规则。本地模式的磁盘布局（云端是同一组相对路径 → 文本）：

```
$MICA_HOME/threads/cloud-data-perf/
├── thread.md                      # 核心、自足：要干什么、最近做了什么、关键路径、约束、资源
├── records/
│   └── 2026-12-18-1756-eqjqrh.md  # 每次运行一条，文件名带时间和会话短 id
└── meta.json                      # 名称、id、时间、记录数（程序读）
```

- `thread.md` 的固定小节：`## 要干什么`、`## 最近做了些什么`、`## 关键路径`、`## 约束与验证`、`## 延伸与遗留`、`## 资源`。只有「最近做了些什么」由宿主自动维护（最近 5 条索引），其余由人维护。
- 图片、日志、录屏这类附属文件**不进** thread 目录也不上传：只在 `## 资源` 里记本机路径。
- 示例见 [`examples/cloud-data-perf/`](examples/cloud-data-perf/)：把目录复制到 `$MICA_HOME/threads/` 即可试用。

## 界面与入口

桌面端用宿主共享的**计划侧栏**（清单 `desktop.panel.plan: true`，视图 `view.plan`）显示 Thread，和 Goal 的右侧栏同一套控件：

- **未绑定**：工具栏的侧栏按钮（或「+」菜单的 Thread 行）打开侧栏：卡片在「可选的 Thread」里列出现有 thread（名字 + 要干什么摘要），底部一排按钮点一下即选中；这块不自动展开（`defaultOpen: false`）。
- **「+」菜单 → Thread**：二级菜单（`desktop.panel.submenu` + `view.submenu`）。未绑定时直接列出全部 Thread（名字 + 任务摘要），点一行即绑定；**一旦绑定，本会话就固定在这一个 Thread 上**：二级菜单只回显当前项（`已固定`、不可点），没有退出或切换到别的 Thread。
- **已绑定**：侧栏自动展开（收起后工具栏留一个重新打开的按钮）。顶部是 `Thread` 与 thread 名的状态标；正文按 `thread.md` 的小节铺成卡片（`要干什么` 在最前）；「最近做了些什么」把最近 5 条记录列成带状态图标的清单（摘要 + 时间）；底部共享按钮只有**最新记录**（弹出最新一条 record 全文）——没有退出或切换。
- **输入框下方动作栏的标签**：绑定时在角色选择器旁边出现一个只读 chip（`desktop.panel.tag` + `view.tag`），显示当前 Thread 名，悬停提示「本会话已固定，不能更换」，点了打开这个侧栏。
- 输入框 `/` 的 **Mode** 组里有 `/thread`（`completions` 里声明 `kind: "mode"`），和 Goal 并列。

| 入口 | 作用 |
| --- | --- |
| `/thread` | 查看当前绑定的 Thread |
| `/thread list` | 列出全部 Thread |
| `/thread <名字> [本轮要求]` | 未绑定时选中并固定，可同时发出本轮要求（名字可含空格，按名字或 id 匹配）；已绑定时只认同一个名字，换成别的会被拒绝 |
| `/thread off` | 本会话 Thread 固定后不能退出，只回一句拒绝 |

**本会话内固定**：一旦绑定，提示词里每轮带上进入那次运行时的 `thread.md` 快照（运行中途不重新读，避免前缀漂移），工具 `thread_read` 可按需读 `records/` 与子文档；同一个 Thread 再发要求照常继续，但**不能退出、不能换成别的 Thread**（需要别的 Thread 就新开一个会话）。宿主侧对角色也是同一条规矩：一个会话的角色一旦确定（不是默认角色），本会话内同样不能再改。

## 自动记录

- 提示词约定模型在本轮结束前调用 `thread_record_write`：`summary`（一句话）、`done`、`evidence`、`leftovers`、可选 `artifacts`。宿主生成 `records/<时间>-<会话短id>.md`，在 `thread.md` 的「最近做了些什么」顶部插一行索引（只保留最近 5 条），并刷新 `meta.json`。
- 模型没调用时，`turn:after` 会用用户输入与最后答复自动兜底写一条（摘要以「自动兜底：」开头），保证这一轮不漏。
- 记录是纯文本、可手改；「最近做了些什么」的索引格式由宿主生成，模型不拼格式。

## 边界

- 只存文本：本地模式在 `$MICA_HOME/threads/`，云模式在 Session Service 的 thread 文档里；图片等附属文件仍只记本机路径，不上传。
- 一条会话只绑定一个 Thread，绑定后本会话内固定：不能退出、不能更换；要换 Thread 请新开一个会话。
- 选中后不能在会话中途撤销已经写下的记录。
- 宿主对角色同样锁定：会话角色一旦确定（不是默认角色），本会话内不能再改。
- 侧栏底部「最新记录」弹出最近一条 record 的全文；更早的记录在 `records/` 目录里手动查看。
