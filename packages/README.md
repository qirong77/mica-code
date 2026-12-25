# packages

`packages/` 存放 Mica Code 的内部可复用包。可运行的应用放在 `apps/`（CLI、桌面、配置 Web、官网），这里的包主要负责沉淀稳定的领域能力和公共 API。

## 包说明

`mica-common` 提供 `TurnPolicy` 和 `TurnImage`。常驻宿主在 `mica-runtime` 的 `RuntimeTurnBeforeHookEvent.control` 上接受一次绑定，通过 `mica-agent` 的 `AgentQueryOptions.policy` 传给模型循环。`mica-plugin` 的同步委派支持图片上下文、请求边界预算和严格工具白名单。

桌面插件前端的 `api.documents.read/write` 在各自 `plugin-data/<id>/documents/` 中保存带版本的独立 JSON 文档（6 MiB，CAS 和原子写），配置用 `readData/writeData`（256 KiB）；成功写入返回 `{ ok: true, version }`，直接用于下一次 CAS。前端与 `ctx.data` 均提供 `documents.version(key)`，仅返回 `{ version: string | null }`，检查外部变更无需传输或在页面解析正文；版本仍是相同的原始内容 SHA-256，缺文件为 null，损坏 JSON 与读取错误显式报错。底层查询为 `mica-plugin/PluginData.ts` 的 `readPluginDataVersion(home, id, { key? })`。整页可用 `api.page.beforeClose` 等待保存后再返回。细节见 [插件文档](../plugins/README.md#插件独立文档与隔离-web-页面)。

随包插件整页的 `api.ui.Conversation` 可按稳定 `scope` 嵌入宿主完整 Mica 对话，复用模型/角色/推理、工具、Ask、队列及会话设置。宿主按插件与 scope 保留会话指针，正文仍是普通 Mica 会话，草稿共享；显式引用 `reference.getText()` 只追加草稿、不发送，切范围或卸载后的迟到结果丢弃。使用约定见 [嵌入 Mica 对话](../plugins/README.md#嵌入-mica-对话)。

插件动作输入 `PluginActionInput.cwd` 来自发起方工作区（可省略），配置页 `ConfigWebApp.actionCwd` 与
`runPluginAction(id, action, values, cwd)` 在 HTTP / IPC / CLI 间传递，不从服务进程推断。
`mica-plugin` 的 `createPluginStatus()` 纯函数生成装配快照，`ctx.pluginStatus?.()` 读取当前 manager
的本地装配结论；共享 `plugin-status.json` 只用于展示最近宿主状态，不用于运行归因。

- `mica-config-ui` 的 `readPluginStatusRows(id)` 提供单插件的声明式状态刷新；`mica-plugin` 的 `status[].live` 绑定独立状态文档，`actions[].requiresSavedSettings` 让配置页先确认保存再执行。

`ctx.ui.notice` 用 `title` 指定纯文本标题、`status` 表示进度或结果、`displayContent` 提供短结论；完整正文随 notice 保存，桌面端可展开查看。`command` 是更新键，不依赖标题。见 [插件回执](../plugins/README.md#主会话里的插件回执)。

`mica-plugin` 的 `PluginDesktopLauncher` 与 `PluginLauncherContext` 描述随包系统启动器：
清单声明全局快捷键，桌面运行时按插件承载独立浮窗与 `launcher.js` 后端，不依赖聊天会话。
后端可读写插件设置、版本化数据并使用私有 `dataDirectory`、`background` 调度（100ms 起）、健康报告与
原生窗口 `control`；`background: true` 在启用时初始化后端，`shortcutSetting` 让快捷键跟随设置。
停用时统一回收。启动器可声明隔离网页视图，
由插件界面经 `api.launcher.web` 控制导航。完整约定见 [插件文档](../plugins/README.md)。

清单 `desktop.background` 为无窗口的桌面后台加载 `launcher.js`。`PluginManifest.documentationUrl` 为插件设置页指定 HTTPS 配置指南。

`mica-plugin` 的 `PluginTurnPrepareEvent` 描述持久 headless 会话的异步轮前维护钩子：
在 lease 内、用户输入落盘前读取前后模型配置、输入来源、上一轮状态和当前上下文大小，并可压缩历史。

`mica-plugin` 的 `ctx.agent.compactIdleHistory()` 在轮次之外改会话快照：一次调用只占一个
lease、一个维护窗口、一次落盘。`{ mode: 'quick', clearToolResultsOnly: true }` 只清工具输出，
保留调用和其它消息；`{ mode: 'quick' }` 聚合工具参数与结构；`{ mode: 'model' }` 才调用摘要
模型。失败/取消、`shouldApply` 在提交前回 false、或估算没变小都整体放弃
（`skipped: 'changed' | 'no-gain'`）。`afterApply` 里发的 notice 由同一次保存带下去
（失败一起撤回），成功时客户端按历史重载同步。

`mica-plugin` 的 `PluginManifest.desktopClientData` 由可选的清单 `desktop.clientData` 解析（默认 false），
用于原生客户端插件数据授权。`api.client` 的本机数据、探活和窗口动作不随当前远程运行时切换；
本机外壳仅开放显式声明且未停用的随包插件数据，浏览器里该能力为 null。

- `mica-agent`：agent 抽象、pi-ai 模型适配、共享工具循环与 prompt 构建。`PiModelClient` 统一处理 Chat Completions、Responses、Anthropic Messages 和 Google Generative AI；`ModelMessage`、`PiHistoryNormalizer` 提供跨协议历史与展示投影，快照标记 `messageFormat: 'pi-ai-v1'`。请求用量可附服务商 ID、总耗时与首字等待。生成速率使用成对的 `generationOutputTokens` / `generationDurationMs`，只采纳上游明确报告推理用量且足够长的正文流。`IAgent.getSnapshot({ includeConversation: false })` 可省去展示消息投影。OpenAI Responses 请求按当前 Mica 会话发送派生的 `session-id` 头（不覆盖显式 session/thread 头，不改正文与 `prompt_cache_key`）。
  其请求观察还可由宿主把 provider payload 的工具定义压缩为 `AgentToolSchemas`（近似 token、来源与可信 MCP server 元数据），仅用于会话 Context 展示，不把完整 schema 写入快照。
- `mica-tools`：内置工具、支持文本/图片的工具结果、工具 registry、MCP 工具接入；`MicaTool.canOverlap(input)` 与 `micaTools.isOverlappable(name, input)` 为 provider 提供按调用输入判断的重叠调度能力。子代理文件写入由 `assertWritablePath()` 按精确租约检查；`assertShellPathAccess()` 允许从工作区内包含租约的目录运行命令，外部 checkout 以最近 `.git` 为祖先上界，独立外部路径的祖先只到直接父目录，详见该包 README。
- `mica-control`：受控浏览器 / 终端共用的单工具门面：把服务端动作目录压成文档、把 `{ action, params }` 映射成 HTTP 请求、校验参数名与路径参数，并把截图转成模型可见的图片块。
- `mica-mcp`：MCP 配置读取、server 连接管理和工具注册；图片通过共享 `prepareImageForApi` 检查/缩小，单图失败换成说明，保留混合图文顺序及文本资源，二进制不转成截断的 JSON/base64 文本。
- `mica-ui`：Ink 终端 UI 组件和 UI 状态。
- `mica-runtime`：运行时协议、事件、状态、输入、消息队列，以及 Codex 两套协议（`codexExecEvents.ts` 的 exec `ThreadEvent`、`codexProtocol.ts` 的 app-server v2 JSONL，含 `mica/notice/updated` 会话 notice 实时更新）。
- `@anthropic/ink`：仓库内 vendored 的 Ink 分支，`mica-ui` 各组件唯一的 Ink 来源。
- 云端 `CloudSessionStore.flushCompaction()` 提交真实压缩快照并等待确认，`CloudSessionClient.list(5000)` 在完整首屏上自动增量同步。协议见 `apps/session-service/README.md`。
- `mica-session`：统一会话协议与本地 SQLite adapter，云端 adapter 使用同一份 `SessionStoreLike` / `SessionController` 契约；本地租约提供临时运行进度，云端 headless 轮次可在同机通过私有 Unix socket 读取实时显示帧，跨机按已确认 checkpoint 跟随。活跃 writer 存在时拒绝删除。
- `mica-config`：本地配置读写；provider 模型列表由用户手填，`defaultModel` 配置新会话的 provider/model/effort，`micaConfig.resetSessionModelDefaults()` 重读默认值。机器身份在 `machine.json`，`readMachineSelfIds()` 交出「当前 id + 用过的旧 id」，换过数据目录之后仍能认出自己写的历史。
- `mica-commands`：通用斜杠命令注册与分发。
- `mica-builtin-commands`：Mica Code 内置产品命令。
- `mica-context` 提供会话压缩与 `currentContextUsage(snapshot)`，供终端、桌面与配置页共用。
- `mica-skills`：用户 skills 的扫描、解析和缓存。
- `mica-plugin`：插件生命周期、hooks、service container、host capability context（含跨宿主共享插件数据 `ctx.data`、委派子代理的 `ctx.subagents`、有界只读历史投影 `ctx.historicalSessions` 与对话右侧面板 `ctx.desktop.panel` 能力），`ctx.data` 使用统一的 CAS、跨进程锁和原子写；`ctx.subagents.tasks.restart(taskId)` 在原 owner 下创建带原任务上下文的替代任务并返回新 ID（不是断点续跑），以及插件包格式（`plugin.json` 清单、目录加载器、用户插件装载、`writePluginStatus()` 写全部插件的装配结论与宿主、启停状态）；启停是运行期能力：资源按插件登记，`syncPluginState()` 在每轮开始时对齐名单，改完不必重开会话。`AgentObservationEvent` 定义 `agent:observe` 的只读运行观察协议，覆盖运行、请求、工具、用量和终态。
- `mica-plugin/PluginMcp.ts` 提供独立插件 MCP 的 `PluginMcpContext` / `PluginMcpTool` / `PluginMcpHandler` 契约及路径命名 helpers；随包 `mcp: true` 模块由应用挂在同端口 `/plugin/<id>/mcp`，不经会话工具 registry 重复注册。模块上下文复用绑定插件的 CAS 数据与只读设置，MCP 编解码、schema 校验与启停释放由应用宿主负责。
- `mica-plugin/PluginApi.ts` 提供独立插件机读接口的 `PluginApiContext` / `PluginApiHandler` / `PluginApiEndpoint` 契约、`PluginApiError(status, code, message)` 与 `pluginApiBasePath` / `pluginApiPath` / `pluginApiId` / `pluginApiSegments` 路径 helpers：随包 `api: true` 模块由应用挂在同端口 `/plugin/<id>/api`，根路径回接口文档，其余路径按方法与 JSON 体分派，失败只透出插件声明的状态码、code 与文案。业务校验、CAS 版本与并发/时限/字节预算分别由插件与宿主负责。
- `mica-plugin/PluginWeb.ts` 定义随包只读 `web.ts` 的上下文与查询目录，清单 `web: true` 声明后由主运行时托管 `GET /plugins/<id>/api/<query>`，前端通过 `api.web.read()` 使用；查询受取消、时间、并发和 JSON 字节预算约束，不暴露原始 HTTP 或任意 channel。`PluginDesktopPage.route?` 与 `mica-web-shared` 的页面路径 helpers 允许清单注册 `/plugins/<id>/<route>`，未声明 route 的页面仍使用 `/plugins/pages/<id>`。停用及完整访问守卫由宿主统一负责。
- `mica-plugin` 的 `PluginOperations` / `ctx.operations?.run()` 观察固定业务 `outcome/code`，插件命令/动作/菜单/后台结果均支持；常驻重复 success/skipped/waiting采用按分钟计数，不再每 tick 两条日志，并与 `mica-diagnostics/operation.ts` 共用元数据操作观察：宿主自动覆盖插件工具、命令、面板/动作、菜单、后台、数据和生命周期，无会话操作也记录而不伪造运行。`PluginLauncherHandler.request` 第三个可选 context 透传 `signal`；MCP 重连只刷新目标服务的工具快照，不因另一服务临时 tools/list 失败撤掉其工具。
- `PluginHealthInput.issueKey?` 指定独立恢复边界，默认 `runtime`；健康存储使用 schemaVersion 2 issues，`read()` 聚合最高严重度，业务 ok/clear 不影响独立的 `llm:degraded`。旧形态不解析。
- `mica-plugin` 的 `PluginPanelIcon` 支持 `play`、`pause` 和 `stop`。计划侧栏底部的动作同时显示图标和文字。`PluginPanelPlan.showProgress` 为 `false` 时，`PluginPanelPlanItem.action` 指定点击整行触发的动作，宿主同时回传行 `key`。计划分区支持 `markdown` 和 `collapsed`。
- 插件快捷按钮的 `preview.note` 为 HTTP(S) 地址时按链接长度上限处理（2000 字符），其他说明保持 400 字符。
- 插件面板编辑器的正文上限为 200000 字符：超限读取只读告知、超限提交拒绝且不调用处理器，空字符串正文可正常提交；不静默截断可写内容。
- `mica-official-plugins`：官方插件目录。清单来自仓库根 `plugins/<id>/plugin.json`，入口静态登记；只想列清单的宿主用 `manifests.js`，避免把插件实现拖进进程。
- 会话体验扩展使用 `mica-plugin` 的 `PluginPanelView.cards` 摘要卡与 `createPluginExperience()` 本地元数据记录；`summarizePluginExperience()` 提供可自动化分析的版本化聚合。面板操作统一走这份事件记录，格式见 [埋点与导出](../docs/plugin-experience.md)。
- `mica-common`：跨包共享的底层工具，包括图片格式与尺寸识别、`chatQuote.ts` 的「引用对话」文本约定、`promptText.ts` 的消息定位归一化（CLI 与桌面端共用的 `comparableText`）、`capabilities.ts` 的会话能力开关、`todoState.ts` 的待办解析归一化与展示投影（TUI 面板与 desktop 计划 dock 共用）。
- `mica-common/subagentState.ts` 的 `isStoredSubagentTask` 统一校验任务记录；任务只使用每任务独立文件，旧会话级数组不再支持。
- `mica-diagnostics`： 操作、插件日志和失败通知以装载版本及 pid/generation 归属，独立 writer-health 持久检查点保留采集丢失下界，不以零样本冒充健康。诊断日志的唯一写入器（node-only）。JSONL 落 `resolveLogDir()`、2s 批量 flush、7 天与 256MB 保留策略、环形缓冲与慢操作聚合；`startMemorySampler()` 让每个常驻进程每 30s 上报自己的 `memoryUsage()`，`readPerformanceSummary()` 把渲染采样、通道耗时与进程内存聚合成配置页 Performance 用的形状。桌面运行时、Electron 主进程、`mica app-server`、TUI、`mica exec` 共用这一份。
- `mica-web-shared`：`apps/desktop` renderer 与其运行时共用的纯函数（端口常量与「本机」地址、单端口上的路径约定、时间/token/工具图标与展示名格式化、界面状态的补丁语义、侧栏会话搜索的匹配/高亮/片段、模型用量来源分类与无会话用量账本的解析），无 React、无运行时依赖。
- `mica-file-mentions`：`@` 文件补全的唯一实现（触发判定、工作区扫描 + 缓存、评分排序、插入文本）。CLI 输入框/插件与 `apps/desktop` 的聊天输入框共用它，纯逻辑在 `rank.ts`，Node 侧扫描在 `search.ts`。
- `mica-config-ui`：配置页（Mica Config）的唯一实现——页面组件、数据动作与共享类型；Web 基础控件统一以 Arco Design React 实现，公开 `Input` / `InputNumber` / `Select`、全应用 `ArcoProvider`、富内容浮层 `ArcoPopover`、共享折叠 `useBodyAnimation`、Arco 级联动作菜单 `MenuSubmenu`、共享动作菜单 `MenuList` / `MenuItem` / `MenuSeparator`、透传原生按钮事件与 ref 的 `ArcoAction` 和保留业务接口的按钮、开关、下拉、日期、表格供宿主与插件复用，布局不由组件库接管。浏览器宿主 `apps/config-web` 用它托管页面（HTTP `/api/*`），桌面宿主 `apps/desktop` 直接渲染它的组件、数据走运行时 IPC，两端共用 `web/actionClient.ts` 传递具名参数，`sessionView.ts` 提供相同的会话详情、分页与上下文计算。

  `Segmented` 复用 Arco Radio.Group，`variant` 提供 `segmented` / `radio` / `cards` 三种单选布局，选项标签接受 ReactNode；图文卡片与紧凑设置项也使用这一份控件，默认外观保持原样。

`@mica-config-ui/web` 的 `PluginIcon` 在 16px 及以下默认使用单色线稿，`variant="brand"` 在小尺寸下保留已注册的彩色图标，`variant="catalog"` 用于插件页的细描边彩稿。

`@mica-config-ui/web` 导出的 `Modal` 供插件与宿主复用同一份 Arco 弹窗、焦点锁和嵌套 Esc / 焦点恢复。
`DataTable` 统一使用 Arco Table 的 `mini` 密度、排序和分页。插件表格通过 `autoWidth`、`onRow` 使用动态列和可交互行；`Alert` 可用 `action` 添加重试、关闭等操作，浮窗用 `compact`。
`ArcoTooltip` 是共享的 Arco 文本提示控件，随同一套主题；带操作的富内容浮层使用 `ArcoPopover`。

## 应用目录

可运行产品统一放在 `apps/`：

- `apps/cli`：Mica CLI 主应用。
- `apps/desktop`：Electron 桌面应用。
- `apps/config-web`：本地配置 Web 的**浏览器宿主**：Bun HTTP 服务 + 内嵌静态资源（页面与数据层在 `packages/mica-config-ui`）。
- `apps/session-service`：独立 Session Service：单账号 SQLite + 明文对象目录，客户端只经 HTTP 访问。
- `apps/website`：官网与文档站（Astro）。

## 包规范

- 每个包通过 `index.ts` 暴露公共 API，应用层优先从 `index.ts` 引用。
- 子包 README 需要说明包职责、主要能力、使用入口和目录结构。
- 包内实现应保持职责单一，不把应用装配逻辑塞进 package。
- 新增公共能力时同步更新对应包的 README 和导出入口。
- import 路径风格保持与所在文件周边一致。

## 依赖边界

- `mica-common` 不依赖任何产品业务包。
- `mica-agent` 不依赖 UI、session、commands 或应用入口。
- `mica-ui` 不直接调用模型 provider，不持有 agent 运行逻辑。
- `mica-runtime` 的延迟提交可用 `ifIdle` 拒绝排队、`shouldSubmit` 检查历史是否仍匹配；`mica-plugin` 维护窗口支持 `scope: 'input'` 暂缓客户端发送。
- `mica-runtime` 只定义协议和状态原语，不做具体 turn loop 编排。
- `mica-commands` 只放通用命令机制，产品命令放在 `mica-builtin-commands`。
- `mica-builtin-commands` 通过 services 注入外部能力，避免直接导入应用层单例。
- `mica-tools` 统一管理工具定义和执行，MCP 工具也必须通过它注册；`micaTools.getRegisteredSource(name)` 只查询内存中实际注册工具的来源，不读取设置页的兜底目录。
- `mica-session` 只负责持久化，不调用模型、不渲染 UI。
- `mica-plugin` 只提供插件机制；官方插件实现放在仓库根 `plugins/`，由 `mica-official-plugins` 登记。动作、桌面面板与会话菜单的登记由 manager 随插件自动回收；资源按注册逆序释放，单项清理失败不跳过其余资源。

如果新增代码会导致底层包依赖上层包，应优先通过类型、回调、service 或 adapter 注入能力。

`mica-skills` 解析 `default-inject: false` 并保留 `Skill.defaultInject`。`micaSkills.disabledForPrompt()` 合并目录与能力设置，`micaSkills.injectionOverrides()` 把界面选择还原为保存项。默认不注入的 skill 仍保留在完整目录中，显式开启时由配置或会话的 `enabledSkills` 记录。

## 验证

修改 packages 后至少运行：

```bash
bunx tsc --noEmit
```

系统提示词按注入来源组织 XML：`mica-common` 导出 `escapePromptXml` / `wrapPromptXml`，`mica-agent` 包装基础段落与项目文档。`buildSystemPrompt()` 固定使用内置只读的 `<system>` 默认正文；`BuildSystemPromptOptions.baseSystemPrompt` 覆盖入口已移除，这个形态不再支持。磁盘与插件的非默认 Role 统一经 `rolePrompt` 追加为紧接其后的 `<role>` 段，两者同属 system prompt，`default` 不重复追加，`AgentRole` 不再包含 `append` 标志，插件角色带 `tag: "plugin"` 与 `pluginId` 供界面识别。`mica-plugin` 的 `ctx.prompt.section()` 为插件正文统一生成带 `plugin`、`section` 属性的 `injection`。`system-prompt:build` 形态不再支持。插件线程和独立模型请求由 CLI 宿主包装其系统提示词。

插件工具通过 `ctx.tools.register()` 注册时，由 PluginManager 自动注入 `group: { key, label }`（插件 id 与清单名称），宿主传给工具 registry。会话能力与默认能力列表按插件归组，只提供整组开关；工具详情的开关同样作用于整组。

工具行 emoji 的声明处只有工具自己：内置工具类的 `icon`、插件注册选项 `{ icon }`（纯描述工具写 `icon` 字段）。`micaTools.getIcon()` 是唯一解析入口：声明优先，没声明时 `mica-common/toolIcons.ts` 按名字里的语义词推断（`list*` → 📂、`ssh*` → 🖥️、`read*` → 📖），认不出来才用 🧩，不会回落齿轮；MCP 工具按 `mcp__` 前缀统一成插头。界面不再各存一张表；桌面渲染层在另一个进程，读的是 `micaTools.publishIcons()` 写出的 `$MICA_HOME/tool-icons.json` 投影（只有常驻 `mica app-server` 写它）。

提示词段落的可选 `available()` 表达插件自身的启用条件，检查快照返回对应 `available`；不可用时用户正文覆盖也不注入。可用性是即时检查结果，不写入提示词控制文件或会话数据。

Capabilities 的真实会话目录使用 `micaSkills.getCatalog()` 保留技能 `pluginId`，工具目录包含完整 `inputSchema`。全局提示词控制纯类型在 `mica-common/promptControls.ts`，读写在 `mica-config/promptControls.ts`；`PluginPromptSections.inspect(controls?)` 与 `mica-agent/prompt/index.ts` 的 `inspectSystemPrompt(options)` 提供来源快照，宿主将其与最近发送存档分开展示。`PluginPromptSection.label` 和快照的 `pluginName` 只提供可读名称，不影响控制键与 XML；内置段落在界面直接显示段名。`ConfigWebApp.capabilitiesRuntime` 可选适配当前会话的读取与能力选择，独立配置宿主不冒充实际运行时。
