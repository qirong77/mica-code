# 主对话区 UI 形态演示（ui-forms）

一页看全主对话区（`ChatView`）所有块的形态：落盘历史里能造的形态由会话种子写死，
运行期才产生的形态（思考中、工具行、计划、后台任务、等待、排队、Ask 卡）由本地
mock provider 驱动真实 app-server 跑一轮产生。页面本身是桌面 Web 运行时托管的
真实 renderer，只隔离了 `MICA_HOME` / user-data / 端口，模型是这个目录里的脚本。

这套东西的用途是**统一视觉语言的回归基线**：改主对话区任何一块的样式或结构，
在这里一轮跑完就能对照全部形态。向上滚到「把这份很长的排查报告总结一下」，对照摘要三态、
压缩记录、通知和重试。它们的 2px 左线应与思考、任务区对齐，展开时覆盖整段内容。
用户气泡、助手正文、Ask 卡和排队行不带状态线。改了 `ChatView`、`SessionBlock` 或 CSS，
请顺手更新本目录的形态清单。

## 跑法

前置：桌面 renderer 已构建（`apps/desktop/out/renderer`），例如在 `apps/desktop`
执行 `npx electron-vite build --ignoreConfigWarning`。下面命令从仓库根目录执行。

```bash
# 1) 隔离 home：mock provider 配置 + 演示工作区（长跑脚本）
node apps/desktop/scripts/ui-forms/seed-config.mjs "$PWD/temp/ui-forms-home" "http://127.0.0.1:8932/v1"
# 2) 单页会话种子：全部落盘形态写进 session.sqlite3（走真实 SessionStore.save）
MICA_HOME="$PWD/temp/ui-forms-home" bun apps/desktop/scripts/ui-forms/seed-session.ts
# 3) mock provider（后台终端保持运行）
DEMO_PROVIDER_PORT=8932 node apps/desktop/scripts/ui-forms/provider.mjs
# 4) 隔离 Web 运行时（端口默认 8907，被占用就换，drive 与浏览器同步换）
#    如果从 Mica 中执行，按 agent/build.md 隔离运行时环境。
env -i HOME="$HOME" PATH="$PATH" USER="$USER" SHELL="$SHELL" TMPDIR="${TMPDIR:-/tmp}" \
MICA_HOME="$PWD/temp/ui-forms-home" \
MICA_DESKTOP_USER_DATA="$PWD/temp/ui-forms-user-data" \
MICA_DESKTOP_PORT=8907 MICA_DESKTOP_HOST=127.0.0.1 \
MICA_LOG_DIR="$PWD/temp/ui-forms-logs" \
MICA_DESKTOP_RENDERER="$PWD/apps/desktop/out/renderer" \
  node apps/desktop/out/server/index.mjs --host 127.0.0.1 --port 8907
# 5) 驱动脚本：发一轮、等 Dock 出现、在第二轮思考期排队、冻在 Ask 卡
MICA_HOME="$PWD/temp/ui-forms-home" \
MICA_DESKTOP_USER_DATA="$PWD/temp/ui-forms-user-data" \
MICA_DESKTOP_PORT=8907 node apps/desktop/scripts/ui-forms/drive.mjs
# 打开 http://127.0.0.1:8907/?session=20261223T130000Z-uiall1
```

drive 跑完还会把工作区状态指向这一条会话（`ui-state.json` 的 workspace + 一次
`ui-state:patch`），所以直接打开根路径也会落在这一页。冻结点证据写在
`$MICA_HOME/ui-one-session.json`（Ask 标题 + 排队项）。

## 一页里有什么（形态清单）

会话 `20261223T130000Z-uiall1`，上半是落盘历史，下半是现场一轮重复追加：

落盘形态（`seed-session.ts` 的 `rows`）：
- 上翻离开底部后显示「回到最新」，正文边缘只在有内容的方向渐隐；短视口检查图标不压在思考文字中央。代码块用悬停或键盘显示复制与展开，触屏直接可见。
- 左侧提问导航：桌面逐轮刻度，不带顶部箭头；悬停稍停在旁边展开带时间与条数的完整提问列表（可筛选、可滚动、点选切换，悬停展开不抢焦点、不滚正文，离开后收起）；点击跳转、拖动连续定位。右键、键盘或触屏手柄主动展开并加载全部更早历史。
- 用户气泡、助手多段（中间段无脚注、末段脚注）、Markdown（标题/列表/表格/代码块）
- 能力引用标签 `[skill:...]`、行内代码、路径文本
- 系统事件行（渲染成通知）
- 长回复摘要 `DigestNotice`：已完成（蓝线，可折叠及展开全文）/ 进行中（灰线，单行转动图标）/ 未生成（琥珀线，保留原因）
- 插件主动发出的「子代理核对」示例回执：`title` 和 `status` 同行，`displayContent` 为短结论，展开显示完整正文。刷新后只保留一条，不应显示 `review:auth:1`。
- 压缩：检查点默认折叠，展示 `压缩前 1.19M → 保留 131.7K`、最近 9 条和时间；窄屏数字移到第二行，
  折叠掉的工具说明行（悬停明细）、`/compact` 命令回执简报（成功 + 进行中）
- 通知：完成 / 提示 / 警告 / 错误 / 进行中；重试：待恢复 / 已恢复 / 已耗尽
- 轮次耗时脚注（`turnTimings` 驱动）

现场形态（`provider.mjs` 的 `[case:allforms]` 一轮，drive 驱动）：

运行中继续输入时，输入框保持普通外观，不显示队列提示；发送队列按钮与停止按钮并排。排队消息与提问卡保持独立。等待选择时，侧栏可按 Awaiting 筛选。

工具从执行中变为完成或失败时，行首文字与图标不应横跳。折叠、重新展开思考块后，历史工具行仍可点开；进入侧栏子会话再从顶栏返回，父会话保留滚动位置。

| 阶段 | 同时可见 |
| --- | --- |
| 第一批工具（约 25 秒） | 思考块（运行中）、工具行（todo / background ×2 / run_shell / wait_for）、计划 Dock、后台任务 Dock（×2）、等待 Dock、状态行 |
| 冻结（Ask 阻塞，1 小时超时） | 计划 Dock、后台任务 Dock（×2）、子代理（`subagent_drive` 行 + 侧栏子会话）、续等的等待、Ask 卡、排队行、思考/工具行、状态行 |

从发起到冻结约 30 秒。第一批只放不到 30 秒的等待，是为了不让人干等；要看更长的等待就把
`wait_for` 的 `timeout_ms` 调大，drive 的 `phase A wait cleared` 上限也要跟着放宽。

排队在第二轮思考期发出（`chat:start` 同节点再发一条，运行中即排队），先排队再启动
续等，所以续等不会被排队顶掉；续等本身是 30 秒观测上限，到期等待行消失，
Ask/排队/计划/后台继续驻留。

子代理完成后可用 **wake** 唤醒空闲的父会话（`plugins/subagent/wake.ts`）。内部系统输入不应显示为用户气泡或额外回执；
父模型给出的解释是普通助手回复。不要把上面的插件回执样例当作每次完成都会自动插入的事件。

## 已知边界（改脚本前先看这里）

- 插件子会话（`subagent_drive`）不进桌面端 SubagentStatusDock——那个 Dock 只投影
  `ctx.subagents` 的进程内任务（`SubagentTaskManager`）。插件子会话在侧栏显示，
  对话流里的调用在思考区显示为 `subagent …` 工具行。
- `subagent_drive` **不能和第一批放一起**：子会话完成后的 wake 注入会顶掉第二轮的模型
  请求，Ask 卡就不会出现（第一次做这套脚本时就是这样卡住的）。放在最后一批、由阻塞的
  `ask_user` 拖着这一轮，既能看到子代理在跑，也能冻住。
- 不要发 `subagent_wait`：不带 session id 时它等所有注册子会话 idle，会把整批卡到超时。
- `wait_for` 单次观测上限 3 分钟；续等靠从工具结果里解析 `wait_id`
  （provider 已做）。Ask 卡默认等 5 分钟，演示脚本里显式传 `timeoutMs: 3600000`。
- provider 用请求计数分轮（主请求第 1/2/3 次），子会话请求按
  `UI_FORMS_SUBAGENT_` 标记单独分流，两边计数互不干扰。回答 Ask 后主轮收尾，
  排队消息随后成为下一轮，provider 只回兜底收尾文本。
- 数据目录（home/user-data/logs）都是运行期生成物，放在 `temp/`，不进仓库；
  脚本本身进仓库，改脚本即改基线。清场：停 provider 与运行时，删
  `temp/ui-forms-*` 即可。

## 怎么加新形态

- 落盘类：往 `seed-session.ts` 的 `rows` 加行（注意宿主投影认的字段：
  `role/content/displayContent/variant/command/status/sentAt/finishedAt`，
  压缩行用 `[Mica compact boundary]` / `[Mica compact checkpoint]` 前缀）。
- 运行期类：往 `provider.mjs` 的 `[case:allforms]` 批次加工具调用，注意调度语义
  （`packages/mica-agent/providers/providerHelpers.ts`）：可重叠工具立即启动、
  只读与 `agent`/`subagent_drive` 并发成批、其余串行且会冲刷前面的并发批。
- 视觉回归：改完 `ChatView` / `assets/main-chat.css` 后重跑本流程，
  逐项核对形态清单（尤其是冻结点的六块是否同屏、左轨颜色是否跟语义色一致）。
