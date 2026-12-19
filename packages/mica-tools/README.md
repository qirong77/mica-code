# mica-tools

`mica-tools` 是 Mica Code 的工具系统包，提供内置工具、工具抽象、工具 registry，以及 MCP 工具注册入口。

## 主要能力

`micaTools.getCatalog()` 返回实际工具的完整 `inputSchema` 与参数摘要、插件分组，供 Capabilities 检查发送给模型的定义；未注册的静态目录占位项可能没有完整 schema。
`micaTools.getRegisteredSource(name)` 只查询实际注册工具的内存来源元数据，不读取静态目录或磁盘。
`micaTools.getIcon(name)` 是工具行 emoji 的唯一解析入口：图标优先用工具自己声明的（内置工具类的 `icon`、插件注册选项 `{ icon }`），没声明时由 `mica-common/toolIcons.ts` 按工具名的语义词推断（`list*` → 📂、`ssh*` → 🖥️、`read*` → 📖），认不出来才用 `FALLBACK_TOOL_ICON` 🧩；MCP 工具按 `mcp__` 前缀统一成插头。不会再回落齿轮。`micaTools.getIcons()` 返回所有非 MCP 工具的 `{ 工具名: emoji }`（含按名字推断的），`micaTools.publishIcons(dir)` 把它投影成 `$MICA_HOME/tool-icons.json` 给拿不到注册表的界面（桌面渲染层）读——每个装配插件的宿主各开一次，工具增减时合并写盘。
插件工具的目录也走同一份投影机制：`micaTools.publishCatalog(dir)` 把带 `group: plugin:<id>` 的运行期工具（名称 / 描述 / 入参 / 归属插件 / 图标）写成 `$MICA_HOME/plugin-tools.json`，工具增减时同一 tick 合并重写，写盘按插件合并不动其它宿主写的组。配置页与桌面设置页不加载插件，靠 `readToolCatalogProjection(dir)` 把这些工具补进「新会话默认值」，读侧按 `plugins-state.json` 过滤停用插件；`RUNTIME_TOOL_DESCRIPTORS` 只留少数通用工具的手写描述，不再为插件业务工具逐条抄一份。

- 提供统一工具基类：`MicaTool`。
- 注册和移除 MCP 工具：`micaTools.registerMcp()`、`micaTools.unregisterMcp()`。
- 获取可提供给模型的工具定义：`micaTools.getDefinitions()`。
- 执行指定工具：`micaTools.execute(name, input, callbacks)`。
- 获取工具调用展示文案：`micaTools.getDisplayText(name, input)`。
- 调度按 `micaTools.isOverlappable(name, input)` 判断调用能否与同消息其他工具重叠；纯等待工具设置 `overlappable: true`，混合操作工具重写 `MicaTool.canOverlap(input)`（例如 `agent` 仅 await/join）。这与决定安全重试的 `readOnly` 独立。
- 运行期工具注册支持 `primaryAgentOnly` 元数据，subagent 工具过滤通过 registry 查询，不硬编码产品工具名。
- 运行期工具注册支持 `skill` 门控：声明后工具照常注册（可执行、进目录与图标投影），但只有本会话加载过那条 skill 才进请求的工具列表。`micaTools.getGateSkill(name)` 只回答「归哪条 skill」，加载记录由会话侧（`AgentRuntime`，`skill` 工具执行时回调 `markSkillLoaded`）持有；被挡住的工具仍被调用时，`execute` 会回「先加载这条 skill」而不是一句「不在允许范围内」。
- 运行期工具注册支持会话条件：`{ available: (owner) => boolean }` 声明后工具照常注册，但由会话侧在每次拼工具列表时按当前会话的 owner 求值，返回 false 就不进请求（`AgentRuntime.isToolEnabledByCapabilities` 调 `micaTools.getAvailability(name)`）。注册表只原样交出这个条件，不替会话求值。

## 内置工具

- `read_file`：读取文件内容。
- `read_image`：读取本地图片或网络图片 URL，并嵌入模型对话。图片在回来时就走 `prepareImageForApi` 的压缩策略（PNG 长边超 1568 按面积平均缩小后无损重编码），结果里的 `Dimensions:` 会标出 `(downscaled from WxH)`，模型据此知道自己看到的不是原始分辨率。长边超过接口上限 8192 的图（JPEG/GIF/WebP 不重编码）直接以工具错误返回，附带 `sips -Z` 的缩小提示，不把请求送到服务端换 400。
- `write_file`：写入或覆盖文件。
- `apply_patch`：应用文件补丁。
- `list_files`：按 glob 模式列出文件。
- `grep_search`：在文件中搜索正则。
- `run_shell`：前台执行 shell 命令并等它结束，严格超时（默认 30s、最长 120s）。
- `background_tasks`：后台任务的四个动作合成一个工具，用 `action` 选：`start` 后台启动 shell 命令并立刻返回 `task_id`（不等待结果）；`list` 列出任务（id / 状态 / pid / 时长 / 输出大小）；`read` 读取某个任务的输出与状态；`kill` 终止仍在运行的任务。
- `wait_for`：等外部条件成立（后台任务结束、进程退出、文件出现或变化、命令/HTTP/端口就绪、固定时长），每次调用最多观察 3 分钟，超时返回可续等的 `wait_id`。超时只停止本次观察，不会终止被观察的后台任务或进程；模型应先检查状态并告知用户，确认正常后再用同一个 `wait_id` 续等。`timeout_ms` 可设置更短的本次观察预算，超过 3 分钟会按 3 分钟处理；可选 `reason` 说明为什么等（展示在客户端「等待中」列表）。除 `kind=command` 会重复执行探测命令外，它只观察、不启动任何东西，且可与同一条消息里其余调用并发执行。用户在等待期间发送消息时，各类等待都会在本次探测边界让位并返回占位结果；HTTP/命令/端口探测只取消本次探测，不取消被观察的进程或服务。`kind=task` 只认 `background_tasks(action: "start")` 的 shell 任务，subagent 任务要用 `agent` 的 `operation=await/join`，也可与其他工具重叠执行；参数类错误（未知 task_id、非法正则、路径越权）立即返回 `failed`，不续等。
- `web_fetch`：抓取 URL 内容。
- `skill`：读取并调用本地 skill 指令。

`web_search` 由 `plugins/web-search` 官方插件注册，工具名与内置工具同形。

「跑起来 / 等 / 看」是三件不同的事：`run_shell` 只跑前台命令；需要后台时用
`background_tasks(action: "start")` 启动，要结果时用 `wait_for(kind="task")` 等、用
`background_tasks(action: "read")` 读。启动、等待与采集各是一条路径，模型不必在一个参数里切换语义；
而后台任务自身的四个动作共用同一份 id 与状态，所以它们就是一个工具的几个 `action`。

## 使用入口

```ts
import { micaTools } from '../packages/mica-tools/index.js';

const definitions = micaTools.getDefinitions();
const result = await micaTools.execute('read_file', { file_path: 'README.md' });
```

## 设计约束

- 所有工具统一通过 registry 暴露给模型和运行时。
- 官方产品插件通过 `PluginContext.tools.register()` 接入；应用 host 将注册转发到本包 registry。
- 工具结果可以是字符串或文本/图片内容块；UI 和日志消费文本投影，provider adapter 负责嵌入图片。
- 新增工具优先继承 `MicaTool` 并提供参数校验、展示文案和错误格式化。
- 文件、shell、网络类工具需要保留边界检查和输出限制。
- `assertWritablePath()` 按子代理的精确文件/目录租约检查文件写入；`assertShellPathAccess()` 允许 cwd 在租约内，或在任务工作区中包含租约的目录里，文件租约因此也能从工作区根运行测试。外部 checkout 的祖先上界是最近的 `.git` 文件或目录，独立外部路径的祖先只到直接父目录。无关兄弟目录及边界之外的祖先仍拒绝。前台、后台与命令等待先按进程目录解析默认 / 相对 cwd，再用同一绝对路径做目录校验、租约检查和执行；不会按任务目录放行却在另一个目录执行。cwd 检查不是 shell 沙箱，命令本身仍需遵守写策略。
- MCP 工具只能通过注册接口接入，便于 server 断开后清理。

## 目录说明

- `MicaTool.ts`：工具基类和执行回调类型。
- `registry.ts`：内置工具、MCP 工具注册和执行分发。
- `ToolApplyPatch.ts`：应用补丁工具。
- `ToolBackgroundTasks.ts`：后台任务工具（`background_tasks`，`start` / `list` / `read` / `kill`）。
- `ToolRunShellBackground.ts`：后台任务的簿记、输出文件、监视与终止实现。
- `ToolGrepSearch.ts`：文件搜索工具。
- `ToolListFiles.ts`：按 glob 列文件。
- `ToolReadFile.ts`：读取文件。
- `ToolReadImage.ts`：读取并返回本地或网络图片。
- `ToolRunShell.ts`：执行 shell 命令。
- `ToolRunShellBackground.ts`：后台 shell 输出与任务控制支持。
- `ToolRunShellOutput.ts`：run_shell 统一输出处理。
- `ToolSkill.ts`：基于 skills 的工具调用。
- `ToolWaitFor.ts`：等待外部条件成立（task/process/file/command/http/port/duration）。
- `waitFor/`：`wait_for` 的条件与等待记录实现（`conditions.ts` 探测各 kind，`registry.ts` 记录活动等待与历史，`types.ts` 是归一化条件类型）。
- `ToolWebFetch.ts`：抓取网址内容。
- `ToolWriteFile.ts`：写入与更新文件。
- `types.ts`：模型侧工具定义类型。
- `runtimeToolDescriptors.ts`：只在会话期注册的工具的目录兜底描述。
- `toolNames.ts`：工具名规范与历史名字映射。
- `utils/`：展示文案、文件历史、错误格式化和输出限制工具。
- `tests/`：`MicaTool` 基类、工具目录与各工具的单测。
- `index.ts`：公共 API 聚合导出。
