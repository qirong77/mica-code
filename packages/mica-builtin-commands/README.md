# mica-builtin-commands

官方 [Thread 插件](../../plugins/thread/README.md) 在 CLI 提供 `/thread <名字> [本轮要求]`、`/thread` 与 `/thread list`；尚无用户或助手消息时可用 `/thread off` 取消，已有对话后固定。`mica exec` / `mica app-server` 启动会话时也可用 `--thread <名字|id>` 直接绑定（`session:launch` guard）。桌面端从输入框左下角「+」菜单 → Thread 选择。Thread 只存文本（本地 `$MICA_HOME/threads/`，云模式存 Session Service 的 thread 文档），命令随插件启停。

`mica-builtin-commands` 是 Mica Code 的内置命令与宿主扩展包。它定义全部产品命令实现（`commands/`）、运行期插件装配（`plugins/`，含 `command-*.ts`、MCP、message queue、文件 mention、`mica-code-app-notify.ts`、session-autonomy）、启动扩展（`startup/`，validate-config、process-diagnostics、file-plugins、model-effort-context）以及 command host 契约与运行时服务类型。运行期插件与启动扩展统一从本包 `index.ts` 导出。

## 主要能力

- `/context` 显示最近请求覆盖的上下文与后续消息增量。压缩保存后即显示新估算，`/context detail` 可查看来源。空对话的 `preview` 展示首次请求的预估开销。
- TUI `/compact` 和 CLI `mica compact --session <id> --tool-results-only` 会聚合旧工具调用与结果、丢弃压缩区的思考并替换媒体，不调用模型。这比桌面「快速压缩」只清工具结果更强。云模式用租约和 revision 检查点保存；详见[压缩](../../agent/agents.md#压缩)。
- 提供全部产品内置命令实现：`/cd`、`/clear`、`/compact`、`/config`、`/exit`、`/fork`、`/model`、`/effort`、`/role`、`/capabilities`、`/mcp`、`/skills`、`/status`、`/task`、`/context`、`/new`、`/rename`、`/resume`。`/commit` 由官方插件 `plugins/commit` 提供，不在本包。
- `/todo [show|hide|clear]` 由官方插件 `plugins/todo` 提供，运行中可用；不在本包实现，停用插件后命令消失。
- 通过 `CommandHostService` 支持 `plugins/command-*.ts` 装配层注册全部命令（TUI 与 headless 共用）。
- `showNotice` 的 `CommandNoticeOptions.title` 是可选展示标题，和原位更新使用的 `command` 键独立。展示规则见[插件回执](../../plugins/README.md#主会话里的插件回执)。
- 客户端可以用 `mica app-server --ask-host` 声明交互式问答能力。远程会话里选项附带的命令由执行端插件在该会话目录运行。[app-server 协议](../../agent/headless.md)
- 提供命令所需的服务类型与注入入口。
- 支持带 UI 面板的命令，例如 `model`、`resume`、`mcp`、`skills`、`task`。
- 支持运行时控制类命令，例如切换模型/effort、恢复会话、上下文压缩、任务切换与分叉；`/task` 会按 session 展示全部 retained subagent 与 active background shell，并可打开任务详情。
- `/task clear` 清理的是当前终端内非当前、空闲的主会话，保留当前与运行中的会话；它不清空所有已完成的子代理或后台 shell 记录。
- 导出 `cycleNextRole`，供输入框 `Shift+Tab` 快捷键循环切换 role。
- 支持通过 `exclusive task` 执行耗时且会改上下文/文件的命令，避免用户并发切换配置导致状态抖动。
- `plugins/file-mention.ts` 只做输入框 `@` 补全的装配（预热门 + provider），触发、工作区扫描、排序与插入文本都在 `packages/mica-file-mentions`（桌面端输入框引用同一份）。

## 使用入口

```ts
import { micaBuiltinCommands } from '@packages/mica-builtin-commands/index.js';

// 示例：按需组合内置命令工厂函数。
const activeAgent = {} as never;
const activeSessionController = {} as never;
const services = {} as never;
const commands = [
  micaBuiltinCommands.createModelCommand(activeAgent, activeSessionController, services),
  micaBuiltinCommands.createEffortCommand(activeAgent, activeSessionController, services),
  micaBuiltinCommands.createStatusCommand(activeAgent),
];
```

## 设计约束

- 命令实现不直接导入应用层单例；需要的能力由 `services` 注入。
- 通用命令注册能力放在 `packages/mica-commands`，本包只放 Mica Code 的内置产品命令。
- 涉及 UI 的命令只负责创建面板或触发交互，不持有长期运行状态。

## 目录说明

```text
packages/mica-builtin-commands/
  index.ts                 公共 API：命令工厂、services 类型
  commandHost.ts           单文件命令插件使用的宿主服务契约
  services.ts              命令依赖的服务接口定义
  README.md
  commands/                各内置斜杠命令实现
  shared/                  命令间共享辅助逻辑
  tests/                   包内全部测试
```

- `commands/`：全部命令工厂，`capabilities`、`cd`、`clear`、`compact`、`config`、`context`、`effort`、`exit`、`fork`、`mcp`、`model`、`new`、`rename`、`resume`、`role`、`skills`、`status`、`task`。
- `shared/`：
  - `commandInput.ts`：列表选择键盘导航。
  - `selectCommand.tsx`：通用选择面板。
  - `configSwitch.ts`：provider/model/effort 切换辅助。
  - `ScrollableCommandDialog.tsx`：命令面板共用的滚动容器与滚动控制器。
- `services.ts`：`CommandRuntimeServices` 与相关类型，避免命令直接依赖应用层。
- `subagentUsage.ts`：helper 子代理（compact 摘要等）的用量记账入口（`recordHelperSubagentUsage`），写进当前会话的 `subagentUsageHistory`。
- `commandHost.ts`：向单文件命令插件暴露 active agent、session controller、runtime services 和统一注册函数。
- `index.ts`：稳定公共导出入口；应用层只应从这里引用。

System prompt 指引统一注册到 `ctx.prompt.section()`，对应插件清单需声明 `requires: ["prompt"]`。段落提供可读 `label`，宿主统一生成带插件与 section 来源的 XML injection 边界；显示名不改变标识、顺序或正文。Loop 使用 -100 的 order，只在循环运行时注入。`session_peers` 用法只在工具描述中提供，不再另注入静态「会话自治」说明。

`session-autonomy` 只保留 order 1100 的 `concurrency` 动态段落，界面直接显示「并发会话」：同一工作目录上还有别的本机会话在跑（`mica-session/localPresence.ts` 的在场记录，即持有运行租约的会话自己登记的那份，`mica peers` 命令同源）时才渲染（没有并发就返回空串、不占 token），内容是同 cwd 会话清单 +「`git status` 不记录作者，不要据此推断归属」。它排在最末，因为内容随别的会话起落变化，放进前缀会连累前面稳定的段落一起让 prompt cache 失效。`session_peers` 读同一份在场记录，只做本机检测、不查云端（本地与云模式都可用）；在场记录缺标题时（登记早于标题生成、或旧版本进程登记的），本地模式用 turn lease 行上已保存的标题补齐，输出首行直接显示标题（读不到才报「标题未读到」），`mica peers` 命令同理。它会列出同 cwd 会话本轮写过的文件——写入路径由 `observeToolExecution`（`mica-tools`）在工具执行后记进本地 SQLite（本地模式；云模式本地 session 库关闭，没有这份台账），`run_shell` 里的重定向不在其中。传 `hours` 时额外列出最近 N 小时内结束的会话：本地模式读本地 SQLite，云模式读会话服务列表并只留本机写的会话（云模式本地 session 库关闭，不读它）；读取失败如实报错，不报「窗口内没有会话」。
