# mica-plugin

持久 headless 会话提供 `turn:prepare` 异步 hook（`PluginTurnPrepareEvent`）：取得 turn
lease 并应用配置后、保存用户输入前执行，供插件观察轮前状态。
事件同时提供 `inputSource` 与 `previousTurnState`；会话压缩不使用这条轮前路径。
插件应自行比较 `previous` 和 `current` 决定策略；手动压缩使用 `compactIdleHistory()`，
将结果落盘并同步展示记录，界面完整展示当前持久化历史。

`mica-plugin` 是 Mica Code 的插件基础设施包。它提供插件基类、生命周期管理、hook 注册和服务容器，用于把可扩展能力与核心运行时解耦。

## 主要能力

- `turn:before` 可经 `control(policy)` 接管本轮检查。`PluginSubagentType.strictTools` 使白名单同样作用于 skill 与 MCP。`ctx.subagents.run` 允许传入本次 `images` 和 `maxTokens`，图片只用于推理，预算在服务商报告用量时检查。面板动作的 `composePrefix: true` 让 `compose` 作为命令前缀插入已有草稿。

- 清单 `documentationUrl` 指向 HTTPS 配置指南，宿主在插件设置页直接显示该链接。

- 随包插件整页可使用宿主提供的 `api.ui.Conversation`，按稳定业务 `scope` 嵌入完整 Mica 对话；模型/角色/推理、工具过程、Ask、队列与会话设置复用同一个 ChatView。宿主保存范围到会话的指针并解析共享 node，正文仍在普通会话中。`reference: { label, getText }` 只在明确点击时读取并追加草稿，不自动发送；业务保存及写回保护由插件负责。完整前端契约见根 [插件文档](../../plugins/README.md#嵌入-mica-对话)，不是 app-server `PluginContext` 的新模型请求能力。

- 客户端插件数据授权：清单 `desktop.clientData`（默认 false，解析为 `PluginManifest.desktopClientData`）
  允许随包插件的前端通过 `api.client.readData/writeData` 访问启动桌面客户端的本机数据。
  授权由本机外壳按随包清单和启停状态检查，远程页面不决定访问范围；原有数据 API 仍访问当前运行时。

- 随包系统启动器：清单 `desktop.launcher` 声明全局快捷键和独立浮窗，界面为插件
  `desktop.jsx` 的 `Launcher`，后端为 `launcher.js` 的 `createLauncher(context)`，
  类型见 `PluginLauncher.ts`。桌面运行时按插件持有唯一实例，不依赖会话；context 提供
  插件设置 get/set、版本化数据、私有 `dataDirectory`、`background`（最小 100ms）、`health` 和绑定插件身份的
  原生 `control`。清单 `desktop.background: true` 使无窗口插件在启用时初始化后端，浮窗插件使用 `desktop.launcher.background: true`。`shortcutSetting` 指向设置键并即时重注册快捷键。
  启动器通过 `context.sessionList?.changed()` 通知宿主已有会话实际落盘；需要更新桌面侧栏元数据时使用宿主提供的 `documents`，由宿主在实际写入时刷新侧栏。
  停用时中止任务并释放资源。可选 `webContent` 为启动器声明隔离的原生网页视图；
  插件界面通过 `api.launcher.web` 管理导航与订阅状态。完整约定见根 `plugins/README.md`。

- 只读运行观察：`AgentObservationEvent` 定义 `agent:observe`，由 `HookRegistry.notify()` 按注册顺序调用，观察者抛错或返回挂起的 Promise 均不阻塞任务。异步完成顺序由观察插件负责，磁盘队列在插件 dispose 时 flush。覆盖主运行的起止、实际请求边界与工具定义、最终 prompt、工具调用/结果、用量、重试及历史改写；不在任何一轮里的工作（压缩摘要、旁问线程、插件 `ctx.llm` 请求）作为独立的 helper 运行出现，带 `helper: { kind, pluginId?, purpose? }` 与完整的请求边界。
- 插件自身的运行事件走独立的 `plugin:observe`（`PluginObservationEvent`）： 新事件为 `schemaVersion: 2`，带装载时 `pluginVersion`、`pid`、`generation`；历史身份标为 unknown，不从当前清单补造。常驻任务失败（`background:failed`：`taskId` / `tick` / `failures` / `error`）与钩子处理函数抛错（`hook:failed`：`hook` / `failures` / `error`）都不属于任何一条 run，挂到某条 run 上会让那条 run 的耗时与失败原因都变假。观察通道自己的 handler 失败不回报，否则 `notify` 会递归调用自己。
- `PluginOperations` / `ctx.operations?.run(operation, task, { signal? })` 的结果可显式携带固定 `outcome/code`；`PluginActionResult`、`PluginPanelActionResult`、`PluginSessionMenuResult` 和 `PluginBackgroundTask.run` 均支持这份可选元数据，为插件内部步骤提供同一套脱敏操作观察。manager 自动覆盖注册的工具/命令、面板视图和动作、菜单、配置动作、常驻 tick、数据、非观察 hook、setup/dispose；一次性动作宿主也有效，无需等待 Harness 插件装配。`operation.start/finish` 写入共享 diagnostics，只有固定元数据，不记录输入/输出/异常原文，不制造 Agent run。同步接口不转成 Promise；取消/拒绝/等待/冲突/忙/部分/未知与故障分开，完成不代表用户验收。

- 定义插件的唯一落盘形态（目录 + `plugin.json` + `setup(ctx)`），以及宿主进程内装配时用的 `Plugin` 基类。
- 管理插件加载、启动和销毁生命周期。正常卸载与启动失败都按资源注册的逆序释放；单项清理失败仍继续释放其余资源，正常卸载结束后以 `AggregateError` 汇总失败。
- 运行期启停：资源按 pluginId 分开登记，`syncPluginState()` 在每轮开始（`turn:before`，优先级 -10000）按 `plugins-state.json` 对齐一次——停用的卸载、重新启用的装配，正在跑的那一轮不受影响。`setupAll()` 里被停用的插件只是**不装配**（注册照旧），所以启用不需要重开进程；装配失败 / 跳过会记在 `attempts` 里，别处的名单变化不会让它们被反复重试。
- 提供 hook registry，用于扩展运行时流程。
- 提供 service container 和 service token，用于插件间共享能力。
- 定义 `PluginContext` capability，由应用注入 runtime queue、工具注册和 UI 扩展入口。
- 定义插件包格式：`plugin.json` 清单（id / name / version / main / assets / dependencies / required / priority / settings / requires / `mica.apiVersion`）、目录加载器与只读扫描（配置页用）。
- 独立 HTTP 接口的用法说明由 `/plugin/<id>/api` 根路径的接口文档提供（`description` / `guide` / `endpoints`，见 `plugins/schedule/api.ts`），不再有单独的按需文档清单字段；输入框 `/` 列 skill、MCP server 与清单 `completions` 条目。
- 维护启停状态（`$MICA_HOME/plugins-state.json`）：停用的插件照常注册、装配阶段跳过；常驻宿主经 `pluginStateSync` 在每轮开始时对齐名单，卸载 / 重新装配单个插件而不必重开会话。
- 插件设置：清单里声明 `settings` 字段，值存 `$MICA_HOME/plugin-settings/<id>.json`，插件用 `ctx.settings.get()` 读。字段标 `perSession: true` 表示「这条会话可以不一样」：会话覆盖存在快照的 `pluginSessionSettings`（只存改过的键），插件改用 `ctx.sessionSettings.get()` 读合并后的生效值，`overrides()` / `set()` / `clear()` 改本会话，需要 `requires` 里有 `sessionSettings`。
- 插件日志：`ctx.logger` 自带文件输出，落在 `resolveLogDir()`（与运行时日志同目录），按天分片、按大小轮转。 `pluginLogPath()` 返回该插件实际存在的最新日志；没有记录时返回日志目录，不创建空日志。
- 本地使用统计：`createPluginExperience(ctx)` 输出版本化的 `plugin:experience` 元数据事件，白名单限制字段、哈希化会话键，不记录正文、路径和地址；插件设置 `telemetry: "false"` 可立即停记。`summarizePluginExperience(lines, { since?, plugin? })` 只读聚合 JSONL，按插件版本分组、按 eventId 去重。导出脚本和口径见 [会话体验卡与埋点](../../docs/plugin-experience.md)。
- 桌面共享容器额外覆盖随包 card/page/launcher 的实际可见曝光、通用控件点击与页面关闭；视图预取/轮询不算曝光，未能确认 visibility-v2 时不补造曝光。前端只发固定 event/surface/action，host 从清单绑定插件版本并过滤字段。
- 计划侧栏的 `PluginPanelPlan.actions` 使用宿主共享按钮，可用 `play`、`pause`、`stop` 等图标搭配 `label` 显示动作。`PluginPanelPlan.showProgress` 为 `false` 时，`PluginPanelPlanItem.action` 指定点击整行触发的动作，宿主同时回传行 `key`。计划分区支持 `markdown` 和 `collapsed`。
- 面板摘要卡：`PluginPanelView.cards` 在输入框上方展示紧凑摘要（每插件最多 3 张），动作走既有面板通道；`revision` 和动作 `key` 由插件配合校验。可选 `impressionAction` 由宿主在可见展示时触发，轮询视图不算曝光。卡片样式和控件由宿主统一提供。
- 插件健康：`ctx.health.report()` 通过固定 issueKey 隔离后台任务、hook、skill、配置、依赖与业务任务；成功兄弟处理器、setup 或其他健康宿主不清除已报告故障。 原子写入 `$MICA_HOME/plugin-health/<id>.json`，配置页据此显示「正常 / 待配置 / 运行出错」。只有插件运行状态写这里；缺宿主能力与装配失败分别由 manager 记入 `setupReport()` / `plugin-status.json` 的 `skipped` 与 `failed`，不进健康文件。成功装配不清除已有运行故障，恢复由插件自己上报。记录（含钩子失败）带当前插件版本，读的一方传 `version` 就只认这一版写的（升级后旧结论自动失效）。
- `PluginHealthInput.issueKey?` 为固定问题标识，缺省 `runtime`；文件使用 `schemaVersion: 2` 的 `issues` 映射。`read()` 聚合最高严重度、`read(key)` 查一项；`report({level:'ok',...})` 和 `clear(key?)` 只恢复指定项，不隐式清全部。LLM 自动降级独立记在 `llm:degraded`，只有原目标/有效新配置请求成功才恢复，缓存降级请求成功不算恢复。旧单条健康形态不解析。
- 提示词贡献：`ctx.prompt.section()` 追加一段 system prompt，随插件启停一起出现 / 消失。
- 会话状态：`ctx.sessionState` 按插件 id 存进会话快照，resume / fork 跟着走。
- 历史会话读取：`ctx.historicalSessions.listRecent()` 是宿主提供的有界只读投影，返回标题、工作目录、状态、用户 / 助手展示消息，
  以及跑过的工具调用（`toolCalls`：名字、参数、结果，均在宿主侧按预算截断）；不开放会话 JSON、provider 历史或跨会话写入；需要它的插件在
  `requires` 中声明 `historicalSessions`。一次性动作宿主也可提供这项能力，因而能从配置页触发历史整理而不伪造当前会话。
- 插件自有数据：`ctx.data` 绑定当前 pluginId，页面、系统启动器与 headless 共用同一份 JSON、
  CAS 版本、跨进程锁与原子写；与会话无关，不随新会话清空或随 fork 复制。
  清单声明 `requires: ["data"]`，缺少 `paths.config` 的宿主整插件跳过；宿主不能直接注入 data 句柄。
- 会话标注：`sessionAnnotations.ts` 按 session 存插件自己的标注（色点、优先级等），插件写自己的数据文件，桌面端会话列表通用地画出来；`sessionTags.ts` 是内置会话标签与 CLI `--tag` 共用的归一化、规范字节、三方合并与打标逻辑。
- 模型请求重写：`ctx.agent.onIterationRewrite()` 在两次模型请求之间改写要发送的历史；`ctx.agent.mode` 回答宿主形态（`session` / `one-shot`），一次性运行里不该跑会额外花钱的后台策略。
- 插件模型请求与主会话共用 pi-ai 适配器；`PluginModelProtocol` 使用主配置的 `ProviderProtocol`，支持 OpenAI Chat/Responses、Anthropic Messages 和 Google Generative AI。历史重写接收 pi 消息，厂商专属思考签名仅由模型适配层解释。
- 委派子代理：`ctx.subagents` 注册子代理类型、前台/后台跑一个、管后台任务。`tasks.restart(taskId)` 在原 owner 下创建带原任务与最近活动的替代任务，返回新任务 ID，不是断点续跑；与 `tasks.get` 一样限于本插件可访问的任务，不存在或不能重启时抛错。机制（建子代理、用量记账、路径租约、完成回注）由宿主提供，插件只决定有哪些类型与工具形状。
- 会话归属：`ctx.session.captureOwner?.(context)` 捕获工具上下文所属 owner，不传上下文则捕获当前会话；异步 notice 传回该 owner，临时状态按生命周期事件的 owner 隔离。
- 内置 skill：**清单 `skills` 声明相对插件目录的路径**（目录里有 `SKILL.md` 就是一条，否则扫一层子目录），
  manager 按 `MicaPlugin.root` 读进来注册，插件不必写代码。注册进来的 skill 与磁盘扫描出来的完全同权
  （system prompt 索引、`skill` 工具、会话能力开关）；磁盘上的同名 skill 优先，被遮蔽的条目会报成一条
  健康状态。正文来自内存 / 需要运行时生成时仍用 `ctx.skills.register()`，`skipped` 同理。
- 随包单条 skill：官方插件编进单二进制后没有 `root`，清单 `skills` 那条路读不到正文——用
  `registerBundledSkill(ctx, { dirName, markdown })`（`PluginBundledSkill.ts`）：正文内嵌
  （`import … with { type: 'text' }`），装配时写到 `$MICA_HOME/<dirName>/SKILL.md`（内容没变不动文件）
  再注册，返回 `{ dir, skill, registration }`。落盘不是可选项：`/` 补全插入的就是 `baseDir/SKILL.md`。
- `default-inject: false` 让 skill 默认不进入提示词索引。`registerBundledSkill` 与 `readPublishedPluginSkills` 保留可选的 `defaultInject`，补全和按名加载仍然可用。
- 工具门控：`ctx.tools.register(tool, { skill: 'name' })` 注册的工具**不进工具列表**，本会话加载过那条
  skill 之后才出现（判定在 `AgentRuntime`，注册表只回答归属）。给「不常用但一用就要一串约定」的能力用。
- 内置角色：普通目录插件从 `MicaPlugin.root` 读取清单 `roles`；编译进产物、没有目录的官方插件可以用
  `embeddedRoles` 发布同样的角色索引。两者都带 `tag: "plugin"`，正文进入角色 prompt 而不是默认 prompt。
- 运行条件：清单里的 `desktop.checks` 声明插件依赖的权限与外部工具，取值只能来自
  `DESKTOP_CHECKS` 目录（`PluginDesktop.ts` 是宿主与插件共用的单一事实来源）。状态由桌面端探测
  并渲染在配置页的插件详情里——插件跑在 app-server 子进程里，既探测不到也渲染不了。
  依赖桌面能力面的插件用 `requires: ["desktop"]` 声明，其它宿主在注册阶段整插件跳过。
- 对话右侧面板：清单的 `desktop.panel` 声明标题、显示条件（角色名）与呈现形态
  （`display: 'drawer' | 'modal'`，默认抽屉；内容超过一屏时用 `modal`，里面按 section 切成页签）
  与入口可见性（`menu: false` 把面板从输入框的「+」菜单里摘掉，默认 `true`；只关这一个入口，
  抽屉、快捷按钮、状态行与设置页里的「打开面板」照旧），插件用
  `ctx.desktop.panel({ view, action })` 交出纯数据的视图与动作分派。宿主负责归一化与渲染，
  所以用户插件（没有前端模块）也有界面；`PluginPanel.ts` 里是类型、进程内登记表
  （`PluginPanelRegistry`）与视图/动作的归一化函数。只在清单声明了面板时才提供这个入口。
  快捷按钮的 `preview.note` 若为完整 HTTP(S) 地址，最长 2000 字符；其他说明最长 400 字符。地址只用于预览，不改变点击动作。
  section 的 `editor` 用 `action` 声明保存动作、`value` 提供原样正文，保存时通过
  `PluginPanelActionInput.text` 回传。空字符串是有效正文，可用于新建或清空内容；读取的正文
  超过 200000 字符时，宿主只返回明确的只读提示，不返回裁剪后的正文供编辑。提交的 `text`
  超过同一上限时直接拒绝，插件 action handler 不会运行，不会静默截断后保存。
  动作回包除了 `message`，还可以声明这几种「跨出面板一步」的效果：`compose`（把文本放进当前
  会话的输入框、不发送）、`newSession`（开一个新会话跑这段提示词，`confirm` 默认 `true`
  表示页面先弹窗让用户看见并编辑）、`dialog`（只读弹窗：`text` 是会换行的正文，
  `columns` + `rows` 是对齐的表格，格子带 `link`
  就交给系统浏览器打开）、`openExternal`（让系统浏览器打开一个地址，只放行 `http(s)` /
  `mailto`，其余 scheme 丢掉）、`openPath`（让宿主在应用里打开这个文件；`focus: true` 只画编辑器、
  收起活动栏与文件树 Git 面板，改一份长文件时用它）与 `openReview`（把主窗口切到编辑器、打开一份对比：
  编辑器停在 Git 面板的 `head` 相对 `base` 上，复用
  它自己的文件列表与 monaco 差异视图；不给 `base` 就按仓库主分支（`origin/HEAD` → `main` →
  `master` → 当前分支）解析，不给 `head` 取该目录当前检出的分支。两边都只从提交里读，
  不读工作区、不切分支、也不改会话目录）。建会话、发送时机、弹窗排版都属于页面，插件只声明意图。
  动作还可回 `openPanel: false`：从「+」菜单二级菜单执行的动作（如绑定一个已有的 Thread）只执行、
  不自动弹出该插件的侧栏；省略时按宿主场景默认（二级菜单动作成功后打开面板）。
- 会话菜单：清单的 `desktop.sessionMenu` 声明菜单项（`label` + `action`，可选
  `icon` 按行指定线性图标名（取值见 `mica-config-ui/web/pluginIcons.tsx` 的 lucide 表，省略回落到插件图标）、
  `position: "top"` 摆到菜单最上面，省略则排在宿主自己的项之后、删除之前），插件用
  `ctx.sessionMenu.register({ run })` 交出按 `action` 分派的处理器（`requires: ["sessionMenu"]`）。
  菜单项走清单是因为右键要立刻画出菜单（不能为它冷启动一个 app-server），处理器留在插件所在
  进程里；`run()` 回 `{ outcome?, code?, copyText?, message? }`，`outcome`/`code` 是
  `OperationOutcome`（与工具、面板动作同一套词表，远程客户端据此分派），`copyText` 由页面写
  剪贴板。`PluginSessionMenu.ts` 里是类型、进程内登记表（`PluginSessionMenuRegistry`）与
  入参/结果归一化。只在清单声明了菜单项时才提供这个入口。同一份清单同时喂两个入口（侧栏会话
  行与对话区右键），插件侧只有一套处理器。
  这一面与 `desktop` 分开：桌面端画在自己的会话右键里，远程会话宿主
  （`mica app-server --session-menu-host`）把同一批动作转给控制端的菜单，两处都只要
  「能注册并跑一次动作」。桌面端保留 `ctx.desktop.sessionMenu({ run })` 这个旧调用面，与
  `ctx.sessionMenu` 指向同一张登记表，旧插件不必改。
- 用户插件装载：`loadUserPlugins()` 扫描 `$MICA_HOME/plugins` 并注册进 manager。常驻宿主
  （TUI、`mica app-server`）都要做这一步，`mica exec` 不装用户插件。
- 装配结论：纯函数 `createPluginStatus()` 从装配报告、文件加载记录、宿主身份和显式 `updatedAt` 生成快照，
  `writePluginStatus()` 复用它把「加载 / 跳过（缺宿主能力）/ 失败」原子写进
  `plugin-status.json`，**官方与用户插件都记**，并写下是哪个宿主装配的（`host`）。配置页
  据此显示「已跳过 · TUI」这类结论；缺哪一面取决于宿主，所以跳过不等于插件坏了。
- 宿主本地快照：`ctx.pluginStatus?: () => PluginStatusFile` 每次从所属 manager 的 `setupReport()` 与用户插件
  加载记录生成，启停后立即反映新状态，不读共享 `plugin-status.json`，不会混入其它会话的装配结果。
  manager 从 `pluginStateSync.host` 取得宿主身份；未提供该身份或 `paths` 的一次性宿主不提供此接口。

## 使用入口

配置页动作的 `PluginActionInput.cwd` 可携带发起方工作区（绝对路径），无上下文时省略；
项目相关动作不应回退到一次性宿主的 `process.cwd()`。setup 先登记独立动作，再按 `tools/session`
能力装配采集与工具；`mica plugin-action` 在所有返回路径释放插件资源。

随包插件与用户插件都只有一种形态：目录 + `plugin.json` + 入口文件 default 导出的 `setup(ctx)`：

```ts
import type { PluginContext } from '@packages/mica-plugin/index.js';

export default function setup(context: PluginContext) {
  const hook = context.hooks.on('turn:after', async () => {});
  context.onDispose(() => hook.dispose());
}
```

`micaPlugin.Plugin` 这个基类只用于宿主进程内直接装配的内置插件（例如 TUI 的
`BuiltInCommandsPlugin`）；文件插件不需要、也不会被包成 class。

### 独立只读 Web 查询与页面地址

随包清单 `web: true` 声明 `web.ts` 的 default `createWeb(context)`，宿主在主 HTTP runtime
现有端口挂载 `GET /plugins/<id>/api/<query>`，不启动会话、子进程或额外服务。

- `PluginWebContext`：`pluginId`、`pluginVersion`、`paths.config`（MICA_HOME）、
  `paths.data`（该插件的数据目录）、只读 `settings.get()`，以及仅含随包清单
  `id/name/version` 的只读 `catalog`；不提供 raw req/res、任意 channel 或其它插件设置。
- `PluginWebHandler`：固定 own-property `queries` 表与可选 `dispose()`；每个查询签名
  `(params: Readonly<Record<string,string>>, { signal: AbortSignal }) => unknown | Promise<unknown>`。
  查询必须只读，遵守取消信号；实例懒加载合并，初始化失败可重试，停用/退出时释放。
  单次 HTTP 调用取消不释放其它读取共用的 handler。
- `isPluginWebQuery(query)` 与 `pluginWebPath(id, query)` 提供纯浏览器安全的名称及端点约定。
  页面用 `api.web.read(query, params?, { signal }?)` 同源带凭据读取；HTTP/JSON 错误明确 reject，
  不支持任意 URL、跨源或通过 `/api/invoke` 绕过边界。
- 只接受 GET，Host/Origin 校验对本机请求同样生效；只读查询每次最多 16 个字符串参数、
  key 64 字符、值 2048 字符、查询串 8 KiB，拒绝重复参数与请求体。单次读取时限 15 秒，
  最多 16 个 HTTP 等待、8 个执行中查询、每插件最多 4 个，整个 JSON 响应上限 1 MiB。
  超时/断连信号传到查询，HTTP 等待立即结算；忽略取消的实际任务在结束前仍占并发槽。
- 清单 `desktop.page.route?: string` 可选 1–64 位字母数字、下划线或短横线，不能为
  `api` / `pages`。声明后页面仅使用 `/plugins/<id>/<route>`；省略则为 `/plugins/pages/<id>`。
  `PluginDesktopPage` 与配置页投影保留这个字段；页面 URL 和 `api.page.setSearch` 由宿主生成。
  路径语法不等于授权，HTTP 和独立页面都精确核对清单及启停状态，页面模块只从随包目录加载。
- `/plugins/*` 未命中一律 404，不作为 SPA/静态资源回退，也不向 share-cookie 开放。
  查询观察使用 `surface: 'page'` 和固定查询名，不复制输入输出；成功读取不代表业务验收。

### 独立插件 MCP

清单 `mcp: true` 声明随包 `mcp.ts` 的独立接口，由应用运行时挂在同一端口的
`/plugin/<id>/mcp`，server 名 `mica-plugin-<id>`。它与会话 `setup(ctx)` 分开装配；清单可用
`mcpRoles` 将它限制在插件角色中，受角色限制的 MCP 不进入默认 `/` 补全，
不依赖会话或页面，不为具体插件在宿主写路由分支。当前仅支持随包模块。

- `PluginMcpContext`：`pluginId`、绑定当前插件的 `data: PluginDataApi`、只读 `settings.get()`。
- `PluginMcpHandler`：`instructions?`、`tools: PluginMcpTool[]`、可选 `dispose()`。
- `PluginMcpTool`：标准 MCP Tool 定义加 `execute(input, { signal })`；返回 JSON 值/文本，失败抛错。
- `PLUGIN_MCP_PREFIX` / `pluginMcpPath(id)` / `pluginMcpId(pathname)` / `pluginMcpServerName(id)`：
  端点和 server 命名的共同约定。

应用宿主实施 Streamable HTTP、schema 校验、启停/退出释放与访问守卫；桌面/Web 的会话宿主
启动时自动合并实际可用的端点，不写账号配置文档，输入补全只读清单而不初始化模块。
用法与完整边界见 [独立 MCP](../../plugins/README.md#独立-mcp)。

### 独立 HTTP 接口

清单 `api: true` 声明随包 `api.ts` 的 `default createApi(context)`，由应用运行时挂在同一端口的
`/plugin/<id>/api`。它与 MCP 的区别只在协议由谁定义：MCP 由 SDK 定义工具，这里由插件给出端点
表与路由处理，调用方看到的是接口文档。

- `PluginApiContext`：`pluginId`、`pluginVersion`、绑定该插件的 `data: PluginDataApi`、只读
  `settings.get()`；不提供 agent、会话、原始 req/res 或额外 socket。
- `PluginApiHandler`：可选 `description` / `guide`，固定 `endpoints` 表与
  `handle(request)`。`request` 给 `method`、已解码并校验过的 `path` 段、`query`、解析后的 JSON
  `body` 与 `signal`；成功返回 `{ status?, body }`，宿主包成 `{ ok: true, data }`。
- 失败抛 `PluginApiError(status, code, message)`，宿主只透出这三样；其它异常统一 500 并归一成
  固定文案，不泄漏内部堆栈。缺少 `expected_version` 这类业务约束由插件自己决定状态码。
- 根路径 `GET /plugin/<id>/api` 由宿主回答文档（`endpoints` 加一条它自己）；其余子路径才进
  `handle`。方法限 `GET/POST/PATCH/PUT/DELETE`（`HEAD` 按 GET），GET 与 DELETE 不带请求体。
- `pluginApiBasePath` / `pluginApiPath` / `pluginApiId` / `pluginApiSegments` 是端点与路径段的
  共同约定：段已解码，空段、`.`、`..` 与编码后的分隔符一律拒绝。
- 宿主负责并发预算、单次 30 秒时限、请求/响应字节上限、启停与退出释放。命名空间在 remoteGate
  之后分派，复用 Host/Origin 校验，未知路径不回落 SPA，分享 cookie 不开放。用法与完整边界见
  [独立 HTTP 接口](../../plugins/README.md#独立-http-接口)。

### 跨宿主插件数据

`PluginData.ts` 是通用 JSON 数据的唯一实现，桌面 host 的 core/store 只转导出它。
`PluginManager` 在 `paths.config` 可用时创建绑定当前 pluginId 的 `ctx.data`：

```ts
const data = context.data!; // plugin.json: requires: ["data"]
const current = data.read<{ items: string[] }>();
const saved = data.write(
  { items: [...(current.value?.items ?? []), 'new'] },
  {
    expectedVersion: current.version,
  },
);
if (!saved.ok) {
  // 冲突时重新读取，只重放本次修改，不要直接重写旧副本。
}

const document = data.documents.read<{ text: string }>('page-1');
const latest = data.documents.version('page-1'); // 仅 { version }，供外部更新检查使用，不传正文。
const result = data.documents.write(
  'page-1',
  { text: '正文' },
  {
    expectedVersion: document.version,
  },
);
// 成功时 result.version 就是本次提交的版本，下一次 CAS 无需为确认版本重读整篇文档。
```

- 接口为同步读写（可以 `await`），缺文件返回 `{ value: null, version: null }`；成功写入返回
  `{ ok: true, version }`，版本冲突或正在保存返回 `{ ok: false, conflict: true, error }`。
  IO、非法路径、序列化或大小错误抛错。泛型只描述插件预期结构，不做 schema 校验。
- 省略 `expectedVersion` 是无条件写；显式 `null` 是「仅在文件不存在时创建」。版本按实际原始
  文件内容（包含末尾换行）计算 SHA-256，CAS 和原子重命名在同一跨进程临界区内完成。
- 普通数据落在 `<paths.config>/plugin-data/<pluginId>/data.json`，序列化 JSON 上限 256 KiB；
  独立文档落在同目录的 `documents/<key>.json`，每篇上限 6 MiB。文件写入权限为 0600。
- 文档 key 为 1–128 位 ASCII 字母数字与 `. _ -`，须以字母数字开头，不含 `..` 或路径分隔符；
  文档路径及锁目录的已有符号链接被拒绝（用户选择的 MICA_HOME 本身可为符号链接）。
- 损坏文档读取会抛错，即使无 CAS 也拒绝覆盖；有效 JSON `null` 与缺文件由 version 区分。
  普通 data.json 保持原有「损坏时 value 为 null，但保留版本」约定，未改变持久化格式。
- `documents.version(key)` 仅返回 `{ version: string | null }`，与 read/write 的原始内容哈希一致，
  缺文件为 null；损坏 JSON、非法路径和 IO 错误仍抛错。宿主当前完整读取并就地校验 JSON，
  不缓存正文，桌面前端使用 `plugin-host:data-version`，网络响应不含正文。
- 底层 `readPluginDataVersion(home, pluginId, { key? })` 省略 key 查询 data.json 的版本，
  该查询同样严格校验 JSON。
- 非插件宿主可从公共入口导入 `createPluginDataApi`、`readPluginData`、`readPluginDataVersion`、`writePluginData`，
  或使用 `pluginDataPath`、encode/decode、校验函数与大小常量；底层函数的可选 `key` 供传输层使用。

### System prompt 扩展

插件统一通过 `context.prompt.section()` 贡献段落，清单声明 `requires: ["prompt"]`。每次组装 system prompt 时同步渲染，空串不贡献内容；不再使用 `system-prompt:build` pipeline。

`PluginPromptSections.inspect(controls?)` 返回按实际顺序排列的来源快照（空动态段也列出），`render(controls?)` 使用同样的开关与正文覆盖。全局控制的段键是 `plugin:<pluginId>/<sectionId>`；Capabilities 可关闭整插件注入或单段、编辑正文与恢复原文，这些操作不会卸载插件工具。无覆盖时顺序与 XML 包装不变。

段落可声明 `label` 作为可读名称；`PluginPromptSections.add(pluginId, section, pluginName?)` 的第三项由
manager 传入注册插件的 `name`，快照以可选 `pluginName` 返回。名称只用于界面，不改段键、排序或
XML。宿主内置段落直接显示能力名，插件段落显示真实来源；与段名相同的来源不重复显示。
工具用法优先写在工具描述里，不用常驻段落再重复一份。manager 自动回收本插件登记的段落，
停用或 setup 失败时不会残留；插件仍可用返回值提前撤下单段。

有独立启用条件的段落可声明 `available: () => boolean`；返回 false 时，该段即使有用户正文覆盖
也不注入，检查快照带 `available: false`，界面不能用段落开关绕过插件的启用设置。返回空正文
仍表示「目前没有动态内容」，用户可覆盖它；这与不可用是两种状态。可用性只属于运行时检查，
不写入全局提示词控制或会话快照。

```ts
const registration = context.prompt!.section({
  id: 'guidance',
  label: '使用策略',
  order: 0,
  render: () => '<guidance>Plugin system guidance.</guidance>',
});
context.onDispose(() => registration.dispose());
```

宿主在 base prompt 之后，按 `order` 从小到大排列（默认 0，同值按注册顺序），并为每个非空段落统一添加边界：

```xml
<injection source="plugin" plugin="example.plugin" section="guidance">
<guidance>Plugin system guidance.</guidance>
</injection>
```

属性由宿主转义；正文保留插件自己的 XML 结构，但 `injection` 是宿主保留标签，其开闭标签会被转义，避免提前关闭或伪造外层边界。这些段落不会写入 user message 或 session provider history。Loop 使用 -100，动态笔记 / 并发提醒放在末尾；会话自治不再另注入静态工具教程。

### 模型请求之间的扩展

某些能力不属于「某个工具」，而是「这次请求要发什么历史」。
但入口刻意做成通用的：任何想裁剪历史、按会话注入上下文、按成本降级的插件都走同一套。

```ts
const registration = context.agent!.onIterationRewrite(async (messages, agent) => {
  if (agent.mode === 'one-shot') return null; // exec 没有下一轮，省不出东西
  const usage = agent.lastUsage();
  if (!usage || usage.inputTokens < 200_000) return null;
  const { messages: next } = await agent.compact(messages, { mode: 'quick' });
  return next;
});
context.onDispose(() => registration.dispose());
```

插件拿到的是**句柄**而不是 agent 本体：只能读最近一次用量、读写自己的会话状态、请求压缩，
改不到 provider 配置、别的插件状态与会话读写面。声明 `requires: ["agent"]` 才会拿到它。

`compact(messages, { mode: 'model', summarize })` 里的 `summarize` 让插件自己发那次摘要请求
（通常就是 `ctx.llm.request`，于是「跟随默认模型 / 服务商与模型 / 失败降级」由组件负责）；
不传则走宿主默认的摘要子代理。压缩怎么压（分段、预算、重试）始终归内核。

### 轮次之外的压缩

`context.agent.compactIdleHistory()` 把**已经落盘的**会话历史压一次。`{ mode: 'quick', clearToolResultsOnly: true }` 只清理工具输出、保留调用与其它消息；
不传 `clearToolResultsOnly` 时，`mode: 'quick'` 把工具
调用与结果聚合成一条占位调用、丢掉思考、把图片与文档换成占位符（不调用模型，对话正文不动）；
`mode: 'model'` 把用户与助手的对话（工具调用与结果不进摘要输入）交给模型写 checkpoint 摘要。
与上面那个句柄里的 `compact()` 的区别是改哪一份：那里改的是一次请求即将发送的历史，
这里把当前压缩结果写回会话快照，并据此同步 `conversationMessages`；对话区完整展示当前
持久化记录，模型压缩后旧历史随之变为摘要加最近几轮，重开会话也读取这份记录。

三种方式互相独立：快速压缩只清工具结果，快速强力压缩只聚合工具参数与结构，模型压缩
显式调用摘要模型。每次调用只执行一种方式、只落一次盘，失败或被取消时整体放弃。

它只在能独占写会话快照的常驻宿主里提供（`mica app-server`）：没有 turn 在跑、没有别的进程
持有 turn lease 时才会执行，否则回 `{ status: 'skipped', reason: 'busy' }`；历史里没有可
清理的内容回 `reason: 'empty'`；压完估算没变小回 `reason: 'no-gain'`（不写盘）；`shouldApply`
在宿主对齐磁盘之后与最终提交之前各问一次，回 `false` 就整体放弃并回 `reason: 'changed'`。
四种 `skipped` 都不是错误、不消耗次数，区别只是「为什么这次没做」——都别报成「压过了」：
调用方会拿 `afterTokens` 判断下一次还要不要压。`shouldApply` 要是纯读、便宜的（通常比一比
消息条数或最后一条消息），模型压缩期间用户完全可能又发了一轮。

`mica exec` 不落盘、TUI 由 `/compact` 负责，两边都不提供——插件应当把它当可选能力。

会话菜单这类**一次点击**的入口，插件回一句 `message` 就够了（要按结果分派就带上
`outcome` / `code`）；要留一条对话里的记录就用
`ctx.ui.notice(content, { command, replace: true })`——同一个 command 只保留最新一条（见
`plugins/README.md` 的「notice 槽」）。

`ctx.ui.notice(content, { title, status, command, displayContent })` 只接收内容与语义。可选 `title` 是纯文本标题，`command` 是独立的进度更新键，`displayContent` 是短结论。完整正文仍保存在 `content`，桌面端按需展开。用法见[主会话里的插件回执](../../plugins/README.md#主会话里的插件回执)。

要在压缩结果旁边一并落盘的写入（`context.ui.notice`）放在 `compactIdleHistory({ afterApply })`
里：宿主在**落盘之前**调它，期间发出的 notice 只进通知日志（宿主不开第二次写、也不单条推送），
压缩与提示是同一次写；压缩失败则连这条提示一起撤回，磁盘上不会留下「压没成、提示却留着」。
成功后客户端按「历史被替换」重载会话，看到的记录里已经有这条提示。回调之外发布的 notice 另行保存。

`withMaintenance({ reason, label, scope: 'input' }, task)` 可在跨轮任务期间推迟客户端发送，同时保留正常的停止、撤回与问答 RPC。历史写入由会话 lease 独占。

要不要在轮次之外动手由插件自己决定。可订阅的客户端信号是 `input:activity`（用户在输入框
里敲了字，桌面端节流发 `mica/input/activity`）与 `input:focus`（焦点放回输入框、还没敲字，
桌面端经 `mica/input/focus` 送出、只在会话没在跑时发）；两者都不保证一定来，TUI 与 `exec`
也不发。**当前官方插件都不订阅它们**：没有哪个插件会在你没有动作时改写历史。

决定「这次值不值得压」用 `context.agent.lastUsage()` 与 `context.agent.contextWindowSize`：
前者是最近一次真实请求的输入量（与界面上的 ctx 徽标同源，压缩会保留它用来对账），后者随会话
切模型变化。不要在插件里自己估一遍历史——估出来的数和用户看到的不一致，阈值判断就会偏。

## 设计约束

- 本包只提供插件机制，不包含具体产品插件。
- 插件通过 context、hooks 和 services 与外部交互，避免直接耦合应用层单例。
- 官方运行期插件位于 `packages/mica-builtin-commands/plugins` 与仓库根 `plugins/`，都不应反向导入 `src/**`。
- 插件包格式见仓库根 `plugins/README.md`：一个插件是一个目录，入口 `default` 导出 `setup(ctx)`。
- 生命周期中注册的资源需要可释放，避免长期运行中的泄漏。`ctx.actions.register()`、`ctx.desktop.panel()`、`ctx.sessionMenu.register()` 与旧的 `ctx.desktop.sessionMenu()` 的登记由 manager 自动回收，正常卸载与启动失败都生效；其余资源用 `ctx.onDispose()` 登记清理。

## 目录说明

- `Plugin.ts`：插件基类和生命周期约定。
- `PluginManager.ts`：插件注册、激活和销毁管理。
- `PluginContext.ts`：插件运行上下文。
- `PluginAgent.ts`：模型请求之间的扩展句柄（`onIterationRewrite` 的注册表与句柄类型）。
- `HookRegistry.ts`、`HookTypes.ts`：hook 类型与注册表。
- `ServiceContainer.ts`、`ServiceToken.ts`：服务容器与 token。
- `PluginManifest.ts`：`plugin.json` 的类型、解析与路径越界校验。
- `FilePluginLoader.ts`：扫描 `$MICA_HOME/plugins/<id>/`，以及不执行代码的 `inspectPlugins`。没有 `plugin.json` 的目录和散落的 `.js` / `.mjs` 都不算插件。
- `PluginState.ts`：启停状态文件的读写。
- `PluginHealth.ts`：插件健康状态（`$MICA_HOME/plugin-health/<id>.json`）的读写。
- `PluginStatus.ts`：宿主装配快照的纯构造与原子写盘。
- `PluginSettings.ts`：设置项的声明类型、规范化读写与按 mtime 刷新的 store，供配置页与插件共用。
- `PluginPrompt.ts`：插件贡献的 system prompt 片段收集。
- `PluginDesktop.ts`：桌面宿主的能力面——检查项目录（`DESKTOP_CHECKS`）、运行条件声明与
  skill 注册的类型。新增一项检查 = 在这里登记 + 桌面端（`apps/desktop/src/main/system/`）实现探测器。
- `PluginPanel.ts`：对话右侧面板的视图类型、`PluginPanelRegistry` 与视图/动作归一化。
- `PluginSessionMenu.ts`：会话菜单动作的类型（含 `ctx.sessionMenu.register()` 的注册口）、`PluginSessionMenuRegistry` 与入参/结果归一化。
- `UserPlugins.ts`：`$MICA_HOME/plugins` 的装载。
- `PluginStatus.ts`：`plugin-status.json` 的形状与写盘（全部插件的装配结论 + 写它的宿主）。
- `PluginSubagents.ts`：委派子代理的能力面类型（类型声明、spawn 入参、任务快照、`PluginSubagentRegistry`），宿主实现机制、插件提供策略。
- `PluginSessionState.ts`：插件存进会话快照的状态的大小上限与校验。
- `PluginLlm.ts`：`ctx.llm` 的声明类型、设置字段生成（`useDefaultModel` / `provider` / `model`）、生效值解析与请求封装。每个声明 `llm` 的插件都获得「跟随默认模型」开关（插件无需声明；缺省跟随配置页的默认模型），关掉后从已启用的服务商与它们的模型列表里选；选定的服务商 / 模型不可用时自动降级为默认模型一次，成功后记住这份配置并上报健康状态，改配置即重新尝试。`describePluginLlmView()` 是配置页与会话设置共用的展示状态（摘要、是否可用、可选服务商），界面组件不自行判断能不能用。
- `PluginLog.ts`：插件文件日志（`resolveLogDir()/plugin-<id>-<day>[-n].jsonl`），带分片与过期清理。
- `sessionAnnotations.ts`：会话行标记（`options` + `assignments`）的归一化、归属操作与读写；`readSessionAnnotationsFile()` / `writeSessionAnnotationsFile()` 读写任意一份文件（内置标签在 `$MICA_HOME/session-tags.json`，插件在 `plugin-data/<pluginId>/session-annotations.json`，结构相同）。
- `sessionTags.ts`：内置会话标签的常量、规范编码/解码、`applySessionTags()`（按 id 或显示名匹配、缺失自动新建）与 `mergeSessionTags()` 三方合并；桌面云端同步与 CLI 启动参数共用这一份实现。
- `index.ts`：公共 API 聚合导出。

插件工具通过 `ctx.tools.register()` 注册时，由 PluginManager 自动注入 `group: { key, label }`（插件 id 与清单名称），宿主传给工具 registry。会话能力与默认能力列表按插件归组，只提供整组开关；工具详情的开关同样作用于整组。

注册选项里的 `skill` 是**工具门控**（不是分类）：声明后工具照常注册、照常出现在能力目录与图标投影里，但不进本轮请求的工具列表，直到这个会话加载过那条 skill。`PluginManager` 原样把它转给 `micaTools.registerRuntime()`，由 `getToolGateSkill()` 回答归属、`AgentRuntime.isToolEnabledByCapabilities()` 结合本会话的加载记录判定——注册表是进程级的，不能拿它冒充会话状态。

注册选项里的 `available` 是**会话条件**：`available(owner)` 返回 false 时工具不进本轮请求的工具列表（照常注册、照常出现在能力目录与图标投影里），`owner` 与 `ctx.sessionState` 的 owner 同一口径，由 `AgentRuntime.isToolEnabledByCapabilities()` 按当前会话求值（`micaTools.getAvailability()` 只原样交出声明）。给「用户在会话里选了某个模式才该注入」的工具用——Thread 的两个工具只在会话绑定了 Thread 之后进工具列表。
