# 插件、命令、工具、MCP、Skills

## 插件系统的设计准则

**插件系统仍在持续迭代：实现一个插件时，把「这个插件是否需要先推动插件系统进化」当作设计的一部分，而不是只在现有能力面上将就。**

- 该先重构的信号：需求要读插件拿不到的数据、要靠改别人的数据伪造界面、要依赖宿主里的私有约定、要在多个插件间共享同一份可变状态、或必须为某个插件在宿主里写死分支——出现任一条都说明能力面缺东西，先重构插件系统，再在新机制上实现该插件。
- 重构方向是通用能力面：扩展 `PluginContext` 的某一面（`agent` / `background` / `commands` / `data` / `desktop` / `events` / `hooks` / `session` / `sessionState` / `settings` / `skills` / `tools` / `ui`）或复用已有能力；宿主里不出现具体插件名词，「加个 if 兼容某插件」不算设计。
- 重构与实现同一次变更交付：插件系统改动、受影响的官方插件、`plugins/README.md` 与本文一并更新；不留旧形态兼容分支，不为过渡保留双路径。
- 插件格式或能力面变更后跑 `plugins/**` 相关测试与 `bun run typecheck`；触及工具定义或 prompt 前缀时确认前缀稳定。
- `ctx.prompt.section()` 的段落由 manager 自动登记释放资源，停用或 setup 失败时一起撤下；插件可提前 dispose 单段，重复释放无副作用。
- 段落 `available()` 表达插件自身的启用条件，false 时正文覆盖也不能重新启用；快照的 `available` 供预览和界面开关共用。空正文只代表无动态内容，仍可覆盖；可用性不持久化。

## 插件格式与登记

- 插件只有一种形态：目录 + `plugin.json`（`id` / `name` / `version` / `icon` / `main` / `assets` / `dependencies` / `required` / `priority` / `mica.apiVersion` / `settings` / `llm` / `requires` / `desktop`）+ 入口（`default` 导出 `setup(ctx)`）。`icon` 是配置页插件目录与桌面入口行的图标名，名字空间在 `mica-config-ui/web/pluginIcons.tsx`：官方插件默认用方案 B 小云整彩 SVG（`web/icon-assets/*.svg`，由 `pluginIconAssets.ts` 用 `?raw` 内联，配置页与桌面端共用）；整彩图标各有两套外壳——无底色贴纸 `mascot-<插件 id>`（透明底 + 矢量深蓝 `#132B5E` 描边，当前默认）与带底板 `mascot-tile-<插件 id>`（原方块渐变，暗色主题备选），`PLUGIN_ICON_TILE_DEFAULT` 控制彩稿默认形态，也可在清单里单写 `mascot-tile-<id>`。两套在 16px 及以下默认使用 `compactIcons` 线稿，输入框「+」菜单中的插件入口和角色选择器通过 `variant="brand"` 保留彩稿；`scheduled-tasks`、`connections` 保留 lucide 线性图标（`clock`、`cable`），动作、菜单行等线性图标也用 lucide 名字表；不认的值回落默认图标。格式与字段以 `plugins/README.md` 为准。
- 官方插件在仓库根 `plugins/<id>/`：清单登记在 `mica-official-plugins/manifests.ts`，入口登记在 `index.ts`。用户插件在 `$MICA_HOME/plugins/<id>/`，由 `FilePluginLoader` 启动时加载，id 一律加 `user.` 前缀。
- 插件清单的 `name` 与 `desktop.entry.label` 一律英文（侧栏其它入口也是英文），描述这类正文才写中文。
- 没有 `plugin.json` 的目录、散落成文件的 `.js` / `.mjs` 都不是插件，加载器不猜。
- 新增插件：建目录 → 两处登记 → 测试放插件目录内（vitest 覆盖 `plugins/**`）。

## 启停与装配

- 启停状态在 `$MICA_HOME/plugins-state.json`（`{ "disabled": [...], "enabled": [...] }`）：`disabled` 是显式停用，`enabled` 是用户显式启用过的 id。清单声明 `defaultDisabled: true` 的插件（比如要下载大模型的 voice-input）在用户显式启用之前都算停用；判断停用一律走 `readDisabledPluginIds({ defaultDisabled })`，调用方把清单里的默认停用 id 传进去（官方插件用 `officialDefaultDisabledPluginIds`）。停用的插件**照常注册**、在装配阶段跳过，所以启用只是「再 setup 一次」。
- 常驻宿主（TUI / app-server）在 `baseContext.pluginStateSync` 里交出「怎么重新扫描用户插件」与 `canSyncNow()`，manager 据此跟着 `plugins-state.json` 走：目录事件触发 120ms 去抖对齐，300ms 单 interval 只做一次 stat 兜底；停用的插件立刻卸载、重新启用的立刻装配，并重写 `plugin-status.json`。`canSyncNow()` 为 false（这一轮正在跑）时只记下来，等 `turn:after` 补做——工具与钩子不能从跑到一半的轮次脚底抽走。`turn:before` 仍兜底 stat 一次（容器 / 网络盘可能漏事件），所以漏了也不会错到下一轮之后。一次性宿主（`mica exec`、插件命令 / 动作）没有下一轮可等，名单只在装配时读一次。每插件的资源按 pluginId 分开登记，卸载一个插件不能碰别人的工具、命令与钩子。
- `requires` 必须写全插件触碰的每一面：`actions` / `agent` / `ask` / `background` / `commands` / `data` / `desktop` / `events` / `git` / `historicalSessions` / `hooks` / `llm` / `models` / `operations` / `prompt` / `runtime` / `session` / `sessionMenu` / `sessionSettings` / `sessionState` / `settings` / `skills` / `subagents` / `tools` / `ui`。缺一项整插件跳过，原因写进 `plugin-status.json` 的 `skipped`；跳过**不写** `plugin-health`——缺哪一面是当前宿主的事实（TUI / `mica exec` 没有 `desktop`、也没有 `sessionMenu`），写进所有宿主共享的健康状态会让桌面端显示别的宿主留下的「待配置」。
- `plugin-status.json` 由 `mica-plugin` 的 `writePluginStatus()` 唯一写盘（装配完成与每次启停对齐后各写一次）：记**全部**装配过的插件（官方与用户一视同仁）、写下 `host`（`tui` / `app-server`）。装配结论来自 manager 记的每插件 attempt（`setupReport()`），被停用的插件因此不会留下一条过期的「已加载」。配置页显示「已跳过 · TUI」，跳过不参与「插件坏了」的判定；没有记录时页面如实说「尚未加载」，不给官方插件编默认值。

## 能力面

### actions（不依赖会话的动作）

动作输入可带发起方工作区 `cwd`（绝对路径）：桌面设置页通过 `ConfigWebApp.actionCwd` 传入，独立配置页省略。
需要项目目录的动作缺上下文时应明确提示，不使用一次性宿主的 `process.cwd()` 冒充。
setup 必须先登记独立动作再按能力装配会话工具；动作宿主不伪造 `tools/session`，退出前统一释放注册资源。
清单动作声明 `requiresSavedSettings: true` 时，详情先等自动保存确认，失败就拦截，成功才启动动作且不传草稿。动作进程继承配置页明确传入的 `MICA_HOME`，直接读同一设置仓库。
声明 `onSave: true` 的动作不画按钮，只在该插件设置成功保存后自动执行；适合「配置本身就是操作」的连接/登记流程。执行期间插件写自己的 live `status` 文档，详情页在右上角显示结论。

属于插件、但不属于任何一次会话的操作（登记到外部服务、试连接口、生成访问链接）声明成清单 `actions`，实现用 `ctx.actions.register(key, handler)`，结果是 `{ message?, link? }`。配置页在插件设置下方画按钮、就地显示结果，**不要**为此把用户跳去对话、也不要为此要求会话宿主在线：执行它的是 `mica plugin-action --plugin <id> --action <key>`，一个只装配目标插件的一次性进程（没有 agent、没有 turn）。动作通常要顺手写设置与状态文件（`ctx.settings.set()` + `plugin-data/<id>/data.json`），这样页面刷新后仍能看到结果。做不完的操作（要一串判断、要调工具）就回 `{ newSession: { prompt, send: false } }`：页面开一个新会话、把提示词放进输入框、关掉配置页，等用户按回车后由 agent 去做——提示词要能独立成立（接手的新会话看不到这里的状态）：随包 skill 用 `[skill:名字](绝对路径)` 指过去，要它落在某个仓库里做事就用 `cwd` 指定工作目录；这是与面板动作同一份 `newSession` 形状（归一化在 `mica-plugin/PluginNewSession.ts`），浏览器宿主没有会话可开时如实说「在桌面端里点」。

### background（一直在跑的东西）

随包脚本的解释器必须是真正的 Node（如 `node` 或显式的 Node 路径），不能用安装版的 `process.execPath`：
后者指向 Mica 本身。

需要「一直在跑」的东西（周期轮询、心跳、增量同步）注册成 `ctx.background.register(...)`，不要自己 `setInterval`，更不要装成 launchd / systemd 服务：那种形态在插件停用后还在跑，用户以为关了其实没有。间隔用 `every: number | (() => number)` 声明，退避策略留在插件里；单轮抛错只记健康状态与日志。跟着插件一起结束的子进程在 `ctx.onDispose()` 里杀掉，状态写 `$MICA_HOME/plugin-data/<id>/`。

官方插件载在**每会话**的 app-server 里（会话关掉进程就退），所以「必须活得比会话久」的常驻工作不能只靠进程内循环，要由常驻任务监管一个脱离父进程的子进程；随包脚本先落盘到 `$MICA_HOME` 再用 `node` 跑（computer-use 的 runtime 就是这个模式），源码内嵌由脚本生成。

### skills

`SKILL.md` 的 `default-inject: false` 只关闭默认提示词索引。`registerBundledSkill` 和磁盘解析都保留 `defaultInject`，发布的插件索引也携带该选项，`/` 补全与 `skill` 工具仍可按名使用。`scheduled-tasks` 插件的 `scheduled-tasks` skill 加载后提供 `scheduled_task_create`，通过 `ctx.data` 和桌面端共用 `store.ts` 的保存规则，不另起调度器。`thread` 的 `create-thread` 加载后只在未绑定会话提供 `thread_create`，默认仅创建，明确指定 `bind: true` 才绑定。命令行和桌面宿主都装配这两个 skill，Thread 的桌面面板按 `ctx.desktop?.panel` 是否存在单独装配。

Capabilities 可按插件查看实际工具、技能和提示词贡献。工具归属来自注册时的 `group`，技能归属由 `micaSkills.getCatalog()` 保留当前生效条目的 owner，提示词归属来自 `PluginPromptSections.inspect()`，段落 `label` 与 manager 传入的 `pluginName` 只用于展示，不改变标识和 XML；不使用其它进程写下的状态来冒充当前会话。用户可以在不卸载插件的情况下关掉整插件或单段注入、覆盖或恢复正文，全局控制格式见 `storage.md`。

- 内置 skill 用 `ctx.skills.register()`：正文随包用 `import … with { type: 'text' }` 内嵌，元数据由 `micaSkills.parseMarkdown(SKILL.md)` 解析（frontmatter 是唯一来源），注册后与磁盘 skill 同权（prompt 索引 / `skill` 工具 / 会话能力开关）。磁盘上的同名 skill 优先，被遮蔽的条目从返回值 `skipped` 读出来并 `ctx.health.report()`。`baseDir` 必须是真能读到的目录——单二进制没有插件目录，所以随包资源要先落盘到 `$MICA_HOME/<插件目录>` 再注册（`plugins/computer-use` 是完整示例，源码内嵌由 `scripts/generate-computer-use-sources.mjs` 生成，改 `runtime/**` 必须重跑）；**正文不落盘（`baseDir/SKILL.md` 不存在）的 skill 不会进补全列表**，因为补全插入的就是这条路径。
- 注册成功的内置 skill 由插件系统顺带发布到 `$MICA_HOME/plugin-skills/<pluginId>.json`（`PluginSkills.ts`，一个插件一份、整份重写）：不 setup 插件的宿主（桌面运行时给 `/` 补全、配置页）靠这份索引列出内置 skill，不必为两个名字冷启动会话进程。索引不主动清理（多进程会互相踩），读的时候按 `plugins-state.json` 的停用名单与 `SKILL.md` 是否还在过滤——所以停用插件、卸掉插件之后它立刻从列表消失。
- 插件整块按会话角色门控时（段落、工具、技能一起只对某个角色出现），技能也要声明角色：`ctx.skills.register(skill, { roles: ['需求开发'] })`（空数组＝所有角色）。角色随条目写进索引（`version: 2`，缺 `roles` 的旧索引直接当没有），由读索引的一方按会话角色过滤——索引是全局一份、注册只发生在跑插件的那个进程里，判定只能留在读取侧。
- **随插件分发的 skill 用清单 `skills` 声明**，不要手写 `ctx.skills.register()`，也不要把正文抄到 `$MICA_HOME`：每条是相对插件目录的路径，目录里有 `SKILL.md` 就是一条 skill、否则当容器扫一层子目录（`["skills"]` 带一组、`["./skills/x"]` 带一条）。宿主按 `MicaPlugin.root` 读成运行期 skill，**编辑插件目录里的文件就是编辑 skill**；相对路径以外（绝对路径、`..`）在清单解析阶段就拒绝。目录读不到只报一条健康状态、插件其余能力照常启动。**官方插件不能用这条**：编进单二进制之后没有 `root`，相对路径读不到正文——它们用 `registerBundledSkill(ctx, { dirName, markdown })`（`mica-plugin/PluginBundledSkill.ts`）：内嵌正文写到 `$MICA_HOME/<dirName>/SKILL.md`（内容没变不动文件）再注册，返回落盘目录、解析好的 `skill` 与 `skipped`。`ctx.skills.register()` 仍然保留给正文要动态生成、或随包资源不止一份 `SKILL.md` 的场合（`plugins/computer-use` 的源码内嵌 runtime 就是这一种）。
- **工具可以声明由哪条 skill 打开**：`ctx.tools.register(tool, { skill: 'computer-use' })`。声明后工具照常注册（能执行、进能力目录 / 图标投影），但**不进工具列表**——本会话加载过这条 skill（模型调 `skill` 工具读到正文，`ToolSkill` 回调宿主的 `markSkillLoaded`）之后，它才出现在**下一次迭代**的请求里。判定在会话侧（`AgentRuntime.isToolEnabledByCapabilities` 读 `micaTools.getGateSkill()`），注册表是进程级的、只回答归属：一个进程里可能同时跑着几条会话。加载状态只在内存里，恢复会话后要重读一次 skill，不为此扩会话快照。被挡住的工具若仍被调用，`executeTool` 会直接回「它由 skill `X` 打开，先加载它」。给「不常用但一用就要一串约定」的能力用（Browser Control、Terminal Control、Computer Use），工具定义与配套纪律都不必每轮挂在提示词里。
- **工具可以声明会话条件**：`ctx.tools.register(tool, { available: (owner) => … })`。返回 false 时工具不进本轮工具列表（照常注册、照常出现在能力目录与图标投影里），`owner` 与 `ctx.sessionState` 的 owner 同一口径，判定同样在会话侧（`AgentRuntime.isToolEnabledByCapabilities` 读 `micaTools.getAvailability(name)` 并按当前会话求值）——一个进程里几条会话可以各自满足或不满足条件。给「用户选了某个模式 / 开了某项会话设置后模型才该看到的工具」用：Thread 的 `thread_read` / `thread_record_write` 只在会话绑定了 Thread 之后注入。
- **随插件分发的角色用清单 `roles` 声明**（同一套相对路径规则、同样在解析阶段拒绝越界），正文是 `<插件目录>/roles/<名字>.md`。它与 `$MICA_HOME/role/*.md` 的注入方式相同：非默认角色统一通过 `rolePrompt` **追加**为紧接固定 `<system>` 的 `<role>` 段，同属 system prompt，只写「这个角色额外要遵守什么」，不替换通用约束；内置 `default` 正文只读且不重复追加。宿主装配时写索引 `$MICA_HOME/plugin-roles/<pluginId>.json`（`mica-plugin/PluginRoles.ts`，仍为 `version: 1` 的 `name` / `path` 条目），输入框的角色箭头（`host/chat.js` 的 `listRoles`）与 `/role`（`mica-agent` 的 `listAgentRoles`）都只读索引，不必 setup 插件；磁盘同名角色优先并遮蔽插件那条。读索引的一方要按 `plugins-state.json` 的停用名单过滤（索引要等某个宿主对齐时才清，用户刚关掉插件时那些名字不该还能切到）。改角色 = 改插件目录里的文件。

### session / sessionState / sessionSettings

- 插件感知会话用 `ctx.session`：`describe(owner)`（含 `cwd`，按工作区归档的插件读它而不是缓存进程 cwd）、`messages(owner)`、`rename(title, { owner, source })`；`source: 'auto'` 在人工命名过时被拒绝。
- 需要从历史会话提炼跨会话事实的插件用 `ctx.historicalSessions.listRecent(options)`：宿主只交出有界的持久会话投影（标题、cwd、状态、用户 / 助手展示消息，以及截断过的工具调用 `toolCalls`），不开放会话 JSON、provider 历史或跨会话写入；插件清单必须声明 `historicalSessions`，没有持久会话存储的宿主不提供它。一次性动作宿主可以提供这份投影，供配置页动作生成首批数据。
- 插件里**跨会话共享的数据不能拿会话 id 当身份**：档案按「这份需求 / 这个项目」存，会话只留一个指针（`ctx.sessionState`）；指针缺失或被覆盖时按稳定键认回已有档案，绝不因为换了会话（fork、重开、镜像丢失）就另起一份空的——用户看到的是「我记过的东西又没了」。
- 需要按会话调整的设置项标 `perSession`：默认值仍是 `settings`（配置页写），会话里只存**改过**的键（`pluginSessionSettings[pluginId]`），没改过的继续跟随默认值。插件读 `ctx.sessionSettings.get()`（合并后的生效值），界面由 `mica/pluginSettings/get|set` 驱动，桌面端从会话设置→插件进入。只存改过的键是硬约束：整份存会把当时的默认值固化进老会话。

### agent（改写历史、压缩、维护窗口）

- 持久 headless 会话在取得 lease、刷新并应用本轮配置之后、保存输入之前 await `turn:prepare`；事件携带前后模型配置，插件可据此做轮前维护。前一模型优先取最近一次真实请求的 usage，缺失时取刷新后的会话配置。
- `session-compact` 只通过会话菜单提供手动压缩；快速、强力和模型压缩都由用户明确触发，不在发送前或轮次准备阶段自动改写历史。
- 宿主形态由 `ctx.agent.mode` 回答（`session` / `one-shot`，后者是 `mica exec`），与迭代重写句柄上的同名属性一致；会改变成本或输出的策略只在 `session` 生效。
- 影响模型请求的插件用 `ctx.agent.onIterationRewrite(handler)`：在迭代边界改写接下来要发送的历史。句柄只暴露 `sessionId`、`mode`、`lastUsage()`、`getState()` / `setState()`、`compact()`；这里的 `compact(messages, options)` 只压传入的请求历史副本，不直接改写落盘记录。
- 同一能力面的另一半是 `ctx.agent.compactIdleHistory(options?)`：在轮次之外把已落盘的历史压一次，`mode: 'quick', clearToolResultsOnly: true` 只清工具结果输出并保留调用；`mode: 'quick'` 不传该选项则用原来的本地清理（压缩区里的调用与结果聚合成一条占位调用、思考丢掉、图片与文档换占位符；对话正文与轮次结构不动，不调模型），`mode: 'model'` 把用户与助手的对话（`summaryInput: 'dialogue'`，工具过程不进摘要输入）交给模型写 checkpoint 摘要。它由宿主提供（`HeadlessTurnExecutor.runIdleMaintenance` 取 turn lease → 对齐磁盘 → 调 `compactIdleSessionHistory` → 落盘；宿主把调用方的 `pluginId` 一起传下去，没配自己摘要模型时那笔内核摘要记在插件名下，Stats 的 By source 才看得出来是谁在压），结果为 `applied` 或 `skipped`（`busy` 为会话忙，`empty` 为没有内容，`changed` 为条件失效，`no-gain` 为预计无收益）。要在压缩结果旁边一起落盘的写入（`ctx.ui.notice`）放在 `options.afterApply` 里——宿主在落盘**之前**调它，所以是同一次写；`await` 返回后发布的 notice 另行写入。`mica exec` 不落盘、TUI 走 `/compact`，两边都不提供，插件必须当可选能力。
- 轮次之外判断「现在多大」用 `ctx.agent.lastUsage()` 与 `ctx.agent.contextWindowSize`（与界面上那个 ctx 徽标同源、随会话切模型变化），不要让插件自己估历史：`lastUsage` 是最近一次真实请求的输入量，压缩保留它（Stats 对账口径），所以压完再读不会立刻变小。
- 要占住会话几秒的耗时工作（模型摘要）用 `ctx.agent.withMaintenance({ reason, label }, task)`：窗口开着时宿主通知客户端「别急着发送」，用户这段时间的发送留在客户端的排队行里（可见、可撤回），窗口结束后由客户端补发。只由能跟客户端说话的常驻宿主提供（`mica app-server`），TUI / `mica exec` 里没有，插件写 `agent.withMaintenance ? … : await task()`。`compactIdleHistory` 那条通路已经由宿主开好窗口（`label: '压缩'`），插件自己的耗时任务才需要显式用它。

- 跨轮等待客户端暂缓发送可为 `withMaintenance` 指定 `scope: 'input'`，用户仍可中止和撤回。历史写入另取 turn lease。`compactIdleHistory` 每次只执行快速、强力或模型压缩中的一种，`shouldApply` 在刷新后和提交前核对条件，`changed` 或 `no-gain` 均跳过。延迟投递可用 `ctx.runtime.submit` 的 `ifIdle` 和 `shouldSubmit` 在宿主实际接受输入前核对。

### subagents

- 委派子代理用 `ctx.subagents`：`registerType()` 注册类型（工具白/黑名单、写策略、`maxTurns`）、`run` / `background` 跑一个、`tasks.list|get|kill|wait|restart` 管后台任务、`caller(context)` 解出本次调用所属的委派来源。`restart(taskId)` 使用与 `get` 相同的插件及原 owner 归属检查，返回新任务 ID；它带原任务与最近活动创建替代任务，不是断点续跑，运行中、无权访问或无法重启时抛错。机制（建子代理、用量记账、路径租约、完成回注）在宿主，策略（有哪些类型、工具形状、什么时候委派）在插件；子代理类型挂在注册它的插件名下，插件停用即消失。
- 需要「可复用的隔离子代理」（旁问、连续追问）用 `ctx.subagents.thread({ type, systemPrompt, tools, allowedTools, disallowedTools, model, maxTurns })`：一次建线程、多次 `ask()`，同一线程串行（并发 ask 直接报错）、可用 `usage()` 读请求数与最近用量、`dispose()` 收尾。线程不占 `tasks`、不拿路径租约、绑定 `ask` 当时的当前会话；每次 ask 的用量由宿主以 `origin: 'plugin'` 记进会话 `subagentUsageHistory`。system prompt 是整体替换，插件要自己带上它需要的上下文。
- 插件异步回写先通过 `ctx.session.captureOwner?.(callbacks.context)` 捕获发起者（命令不传上下文则取当前会话），notice 显式传回 owner；`turn:before` / `turn:after` 与会话生命周期按 owner 隔离临时状态，`primaryAgentOnly` 不代表整个 TUI 只有一条主会话。

### ui / logger / health

- 运行归因使用 `ctx.pluginStatus?.()`（当前 manager 内存里的装配快照、动态启停后即时变化），不要用其它进程可覆盖的 `plugin-status.json` 代替。
- setup 异常只走装配报告 / 日志，不写运行健康；hook 错误写入当前插件版本。成功装配不清除 runtime 故障。运行时不接受旧启动错误与真实运行故障混写。

- `desktop.panel.tag: true` 让宿主轮询视图，在桌面输入框下方动作栏或手机输入框内的角色标签旁显示 `view.tag`（`{ label, icon?, title? }`，icon 取 `PLUGIN_PANEL_ICONS`；缺省回退插件图标），只读 chip，点击打开该插件面板。视图还可以给 `tag.clear: { action, key?, label? }` 表示这次选择还能取消：标签右上角悬停时出现一枚 ×（触屏常驻），点它执行该动作取消而不打开面板（宿主走入口动作同一条通路并把回包 `message` 显示出来）；不给 `clear` 就没有 ×。插件只在确实允许取消时才给（例如会话还没跑过一轮），已经生效的选择不要给。
- `desktop.panel.submenu: true` 让「+」菜单里这一行成为二级菜单入口：桌面向右展开，手机在原菜单位置显示 `view.submenu`（`items: [{ action, key?, label, hint?, selected?, disabled?, tone? }]`、`note?`，最多 12 条），点一行执行它的 `action` 并带 `key`，成功后宿主默认打开该插件的面板；动作回包带 `openPanel: false` 时只执行、不弹侧栏（例如绑定一个已有的 Thread）。动态条目（哪些 Thread / 工作区）走视图，清单只声明这一位。
- `desktop.panel.plan: true` 让桌面读取活动计划。`view.plan` 的条目和操作显示在右侧栏，`view.subtitle` 提供进度说明，`sections` 提供各段正文。侧栏入口跟随计划生命周期。底部 `plan.actions` 使用共享 `Button`，同时展示动作图标与文字，图标从 `PLUGIN_PANEL_ICONS` 选择。清单 `desktop.panel.planTrigger: false`（缺省 `true`）时不再在输入框上方画那枚 `plan-side-trigger` 侧栏按钮，面板由插件自己的入口开关（如 `tag`）。`plan.items` 可为空（只画 `sections`）；计划侧栏的 section 支持 `text`、`markdown`、`fields`，带标题的 `collapsed: true` 分区通过 `Collapse` 展开。普通列表 `showProgress: false` 下可给 `items[].action`，点击整行回传动作名和行 `key`，字段草稿按 `draftScope`（该 section 的序号）随底部 `plan.actions` 提交进 `values`；`fields[].disabled: true` 是模板字段：只把 `value` 画成禁用的输入框（多行原样铺开，可省略 `label`），不进草稿、不随动作提交；`fields[].type: 'list'` 是多值列表字段（`value` 换行分隔每项，编辑态一行一项可增删，模板态按列表项展示）。计划侧栏左边缘有拖拽分隔条（`usePaneWidth`，宽度存 `localStorage` 的 `mica.planSideWidth`，缺省 320，双击复位），宽度与对话区让出的边距共用 `.chat-view` 上的 `--plan-side-width`。
- 输入框上方的会话摘要用 `PluginPanelView.cards`（每插件最多 3 张，`id/title/summary/detail/tone/revision/actions/impressionAction`），由宿主复用主题和共享控件；清单 `dynamicShortcuts: true` 使快捷区获取视图。动作带版本 key，插件拒绝旧内容点击。`impressionAction` 只记录实际可见展示，不能在 `view()` 中记录曝光或执行副作用。
- 插件行为埋点用 `createPluginExperience(ctx)`（`PluginExperience.ts`），事件 `plugin:experience`、schemaVersion 1；仅固定动作与结果等元数据，禁放正文、路径、命令与服务地址。声明了 `telemetry` 的插件可即时停记；不声称所有插件都有这个设置项。桌面共享 `PluginSurface` 为随包 card/page/launcher 记录实际可见曝光和控件点击，不把预热/轮询/Suspense 占位当曝光；不支持 visibility-v2 时只保留点击，不猜曝光。导出：`bun scripts/plugin-experience-report.ts`，口径见 `docs/plugin-experience.md`。
- 全插件操作观察由 manager 统一包裹工具、命令、面板视图/动作、配置动作、会话菜单、常驻 tick、非观察类 hook、自有数据和装配/释放；独立 MCP、launcher、页面数据由应用宿主包裹。 业务可返回固定 `outcome/code`（命令、面板、菜单、配置动作及后台任务的公共结果类型均支持）；显式终态优先于传输 `ok`，`failure/failed` 归错误、无法识别的显式终态归 unknown，不扫描自然语言推断。后台重复 success/skipped/waiting按分钟合并为 `plugin-heartbeat/background.heartbeat` 的计数与耗时分布，首次结果、失败/取消和状态转换即时记录，flush/dispose 补尾；两种记录不重复计数。`mica-diagnostics/operation.ts` 的 `operation.start/finish` 仅含插件/版本、操作、关联 ID、终态/固定码与耗时，无会话操作不伪造 Agent run。同步处理器保持同步，观察类 hook 不递归埋点；插件内部可用 `ctx.operations?.run('固定操作名', task, { signal })`。成功表示处理器正常完成，不冒充用户验收；取消、拒绝、等待、冲突、忙、部分结果、未知与真正失败分开。

- 用户可见的会话回执走 `ctx.ui.notice(content, { title, command, status, displayContent })`，`title` 是可选纯文本标题，`command` 是独立的进度更新键，`status` 决定图标与颜色。`displayContent` 提供短结论，`content` 存完整正文供桌面展开；TUI 直接显示正文。`surface: 'command_panel'` 是输入框上方的运行中面板（被同一 `command` 的下一条 notice 收尾），默认进对话；headless 宿主直接落进 turn notice 日志。普通回执不指定 `variant`，不把内部代理事件伪装成用户消息。详见 `plugins/README.md` 的「主会话里的插件回执」。
- 用户可见故障（缺配置、外部服务拒绝、请求失败）必须 `ctx.health.report({ issueKey?, level, message, hint })`，不能只写日志。 manager 固定使用 `hook:<name>` / `background:<id>` / `skill:<name>`，业务使用各自依赖/存储/任务 key；只有同一失败处理器验证成功才清它的执行故障，配置通过、缓存命中、拿到 PID 都不代表业务恢复。持久形态为 `schemaVersion: 2` 的 issues 映射，省略 issueKey 仅操作 `runtime`；`read()` 取当前版本最高严重度，`read(key)` / `clear(key)` 只针对该问题，业务 ok 不清掉 `llm:degraded` 等依赖故障。旧单条形态不解析，直接当作没有上报过。记录带插件版本，读取传 `version` 只认这一版。装配失败属于 `plugin-status.json`，不混入运行健康。
- `ctx.logger` 按 pluginId 注入，经 `mica-diagnostics.enqueueLogEntry` 同一有界批量 writer（信封含可信插件版本、pid 与随机进程 generation，历史缺失身份保持 unknown） 写 `resolveLogDir()/plugin-<id>-<day>[-n].jsonl`（2 MiB 分片、7 天清理、`MICA_PLUGIN_LOG=0` 关闭）。信封统一 at/scope/pluginId/plugin/data，Performance 读取规范化历史 time/plugin。生产者栈不逐条同步扫描/写盘；共享 stats 暴露溢出、序列化和写失败计数。配置页日志入口取实际存在的最新日期/分片；无日志返回真实目录，不使用未来路径。

### ask（问用户一个问题，等一个回答）

- `ctx.ask.request(question, { signal })` 把一道选择题交给客户端：`title` 一句话问题、`detail` 补充说明、`options`（`id` / `label` / `description`，最多 8 个）、可选的 `multiple` / `timeoutMs` / `summary`。自由输入框（`custom`）**没有开关、永远画**：选项是模型想的，想不全时用户必须有地方说自己的答案；插件能收窄的只有「画不画选项」。客户端显示超时倒计时；用户在自由输入框编辑时，倒计时与宿主实际超时一起暂停，停止编辑后恢复。答案 `{ optionIds, custom?, cancelled, reason }`，`reason` 取 `answered` / `cancelled` / `timeout` / `aborted`。
- **它在工具里 await 到用户点选为止，然后回到同一次迭代**——不追加消息、不开新一轮，所以「选完之后直接继续」不需要任何投递机制。改写/中止由传进去的 `AbortSignal` 结束（工具拿到的 `callbacks.signal`），宿主会同时撤掉那张卡片。
- 选项上的 `prompt` / `command` 不进客户端，只回到插件手里： Ask 工具保守归写/执行类，禁止整轮重试重放；命令绑定提问前捕获的 owner/cwd 和本轮 signal，停止/失败/超时后不启动下一项，并 TERM→KILL 收尾自己启动的进程组。前者是「选中后要做什么」的一段指令，后者是要当场执行的命令。真正执行命令的是插件（`ask` 只负责问答），所以「用户点一下就跑脚本」这条路径由插件自己实现并负责把它写进用户看得见的地方。
- 超时不是错误：拿到的仍是 `cancelled` + `reason: 'timeout'`，插件自己决定退化成什么。
- 官方 Ask 的 `ask_user` 默认等待 5 分钟，插件设置 `timeoutMinutes` 可调整为 1–60 分钟，每次提问重新读取，单次 `timeoutMs` 可覆盖。超时后通过 `ctx.ui.notice` 向提问前捕获的会话 owner 提示「等待回复已超时，将先按保守方案实现第一版」，工具结果要求模型继续安全、可逆的工作；不自动执行选项命令，也不把超时当成高风险操作的授权。宿主通用 `ctx.ask` 的默认等待不受此设置影响。
- **`ctx.ask.post(question)` 不阻塞**，返回 `{ id, answered, dismiss() }`：把卡片发出去插件就继续跑，用户不答也不影响任何东西。用于「后台发现了一件事，问一句要不要处理」这类顺手一问——不要为了问一句把整轮挂住。
- 同一时刻只显示一个问题（输入框上方只有一块位置，两个问题并排时用户分不清在答哪个）。抢占按「谁真的在等」定：阻塞式 `request` 可以顶掉正在显示的 `post`（那个没人等，撤掉不损失），反过来 `post` 撞上 `request` 直接抛错。
- **`display` 逐项开关每个元素**（`icon` / `meta` / `detail` / `options` / `input` / `confirm` / `hint` / `dismiss`），不传就按数据推导（`confirm` 只在多选或能自由输入时出现，`meta` 只在两个以上选项时出现）。提问统一画在输入框上方的 dock 里，不再支持弹窗呈现；选项少、问题短的当场用 `display` 收窄，比让插件各画一套强。
- **等待期间宿主把会话元数据里的 `awaitingInput` 写成 `summary`**（缺省用 `title`），侧栏据此在会话列表那一行显示「在等你选」；答案回来或轮次结束时清掉。`summary` 就是给侧栏那一行用的短句，别拿它当标题。
- 只有能把问题画出来、也能收到点选的宿主提供这一面：桌面端 `mica app-server`，以及带 `--ask-host` 的远程会话宿主（执行端的 `mica app-server`，控制端能点选项）。TUI、`mica exec` 与插件派生的 app-server 子进程没有可点的地方（它们继承环境但不带这个参数），写进 `requires: ["ask"]` 让它整插件跳过，比装载成功却没人回答强。

### llm（插件自己问一次模型）

- 插件自己问一次模型（起标题、写提交说明、长回复摘要、模型压缩）只声明 `plugin.json` 的 `llm`，代码里用 `ctx.llm.request()`：配置项由声明生成（`group: 'llm'` 的普通设置项：`useDefaultModel` / `provider` / `model`）。每个声明 `llm` 的插件都自带「跟随默认模型」开关，**缺省就跟随配置页的默认模型**（`defaultModel`，未配置时取第一个启用服务商，与「新会话默认模型」同一份解析 `readActiveProviderConfig`）；关掉后从配置里已启用的服务商与它们的 `models` 列表里选（候选由宿主经 `PluginLlmView.providers` 提供，不写在清单里），不再手填接口地址 / Key / 协议。请求走 `ctx.llm` → `ctx.models` → `mica-agent/modelText.ts` + `apps/cli/src/plugins/pluginModels.ts`，协议分支、超时中断与用量记账只有一份实现，记录以 `origin: 'plugin'` 落进会话的 `subagentUsageHistory`，并作为一条 `plugin-llm` helper 运行进观察流；配置页的「测试连接」用同一个执行器（`probeModelConnection`，不记账也不进轨迹）。插件里不自建模型 HTTP 客户端，也不自己拼地址 / Key。
- 模型配置的界面只有一份：`mica-config-ui` 的 `LlmSettingsSection`，配置页插件详情与桌面端会话设置都渲染它（会话里带逐字段「跟随默认」，摘要写当前生效的默认模型或选定的服务商 · 模型）。新增宿主入口时复用它，不要再写第二套模型表单；插件也不自带模型配置组件。
- 选定的服务商 / 模型不可用时 `ctx.llm` 自己降级：用配置页的默认模型（`readActiveProviderConfig()`）把这次请求重发一次，成功后记住这份配置（改任意一项就重新尝试），降级原因以 `warn` 上报 `ctx.health`、`describe()` 标「已降级」。abort 不降级；已跟随默认模型且没点名模型时没有第二目标，直接抛错。降级是组件行为，插件不写 `try 自己的 → catch 换默认模型` 这一套。
- `llm` 的键（`useDefaultModel` / `provider` / `model`）不允许再在 `settings` 里重复声明；`provider` / `model` 只在关掉「跟随默认模型」后必填（`requiredWhen`）。跟随默认模型时这两项即使留有旧值也不参与请求、摘要与试连，只有单次 `ctx.llm.request({ model })` 可以显式覆盖模型（走默认服务商，模型名带 `provider/model` 前缀时按前缀路由）。

## 清单驱动的界面

### 设置项与运行状态

- 清单可用 HTTPS `documentationUrl` 在插件设置页提供部署文档链接。
- 设置项在清单 `settings` 里声明，类型 `text` / `password` / `textarea` / `select` / `number` / `switch` / `directories`；数字项可带 `step` 与 `unit`，开关值只能是 `"true"` / `"false"`。`select` 可用 `optionsAction` 从插件动作实时取候选，并用 `createAction` 提供末项「新建」；会话面板与配置页都走同一动作通道，动态动作 key 也算已声明。值存 `$MICA_HOME/plugin-settings/<id>.json`，读取按 mtime 判断是否变化。
- `directories` 是「一组目录」：存储形态仍是换行分隔的文本（`ctx.settings.get()` 读到的就是它），页面把它渲染成目录列表 + 「选择文件夹…」（系统面板，见 `desktop.md` 的 `/pick-directory`），在浏览器宿主里退化成手动输入行。别为多值插件自己发明 JSON 数组格式——那会绕开 `validatePluginSettingValues()` 与所有宿主里同一份控件。
- 校验只有 `validatePluginSettingValues()` 一处：写盘前拒绝，插件读值时同样过一遍；非法值既不落盘也不静默通过。
- 插件自己拿到值（注册换回的口令、探测到的地址）就用 `ctx.settings.set()` 写回去，只改传入的键、其余保持原样，写盘前过同一份校验——不要要求用户复制粘贴，那正是最容易出错的一步。
- 运行条件由清单 `desktop.checks` 声明，取值只能来自 `mica-plugin/PluginDesktop.ts` 的 `DESKTOP_CHECKS`；配置页 Settings → Plugins 的插件详情里渲染成「运行条件」一节（状态 + 打开系统设置），插件跑在 app-server 子进程里、探测不到也渲染不了。新增一种检查项 = 在 `DESKTOP_CHECKS` 登记 + 桌面端实现探测器（`src/main/system/`）。声明了它就写 `requires: ["desktop"]`。
- 运行状态由清单 `status` 声明（`key` / `label` / `type: text|link`），值由插件写进 `$MICA_HOME/plugin-data/<id>/data.json`，配置页插件详情渲染成「运行状态」一节。值是字符串或 `{ text, tone: ok|warn|error }`——插件判断语义，页面只上色；没写过的键显示「尚未上报」，不隐藏。插件详情因此不需要为每个插件各写一套状态界面。
- `status` 行声明 `live: true` 后独立读取 `documents/status.json` 的声明键。只有选中的已启用插件详情在页面可见时才以 1 秒间隔请求 `readPluginStatusRows`，读取只涉及状态，不带设置和凭据。实时值可设置 `expiresAt` 毫秒时间，过期不作当前状态展示；普通状态仍读 `data.json`。
- 「得有人点一下才会好」这类状态另写一条 `attention`（`{ text, tone: warn|error, action? }`，同一份 `data.json`）：侧栏 **Plugins** 入口与插件目录的卡片上出现一枚提示点，点进去是插件详情里的一条提示 + 清单声明过的那个动作按钮，结果就地显示。`action` 必须是清单 `actions` 里的 key，页面丢弃没声明的；没 `text` 或 `tone: ok` 视为撤销。**写不写由插件判断**——没有可执行动作的 warn（远端不可达、本机缺产物）不该上报，一枚点不动的提示比没有更糟；解析与归一化在 `mica-config-ui` 的 `plugins.ts`，侧栏那枚点由 `renderer/src/plugin-attention.js` 每 30 秒重读一次详情。**一条提示只点一次**：页面按「插件 id + 文案」记住点开过的那条（文案里带版本号，所以换了一版是另一条），插件在动作里要把这件事记上账并抹掉 `attention`（存进自己的 `data.json` 或旁边一个 `*-notice.json`）——持续状态每次重算都重新点亮红点，等于一个关不掉的通知。

### completions（`/` 里的条目）

输入框 `/` 里的条目用清单 `completions` 声明（`[{ name, description?, insert, roles? }]`，`name` 不能带空白——`/` 后面的查询按空白截断）：选中只往输入框插 `insert` 那段文本，不执行动作，`/` 是补全而不是命令面板。所有条目都是普通插件条目，与其它能力一起直接列在 `/` 浮层里，不折叠成单个入口；模式类入口（如 Thread）不走 `/` 补全，只从输入框左下角「+」菜单选择（CLI 用 `/thread` 命令）。写清单而不是运行期注册，是为了**没有会话宿主时也能列出来**（刚打开应用、还没跑过任何一轮）：宿主只读官方清单（编译进产物）与 `$MICA_HOME/plugins/*/plugin.json`，不导入插件入口（`host/plugin-completions-core.js`，渲染层并入 `/` 的同一套评分）。停用插件、角色不匹配都跳过；重名只留先出现的那条（用户插件排在官方前面）。

### desktop（入口、整页、面板）与会话菜单（sessionMenu）

**系统启动器**由随包清单 `desktop.launcher`（`title` / `shortcut` / `width` / `height`，可选 `webContent` / `focusOnShow`）声明。
Electron 外壳 `main/plugin-launchers.js` 管理系统快捷键与独立浮窗；页面 `PluginLauncher.jsx`
只挂载插件 `desktop.jsx` 的 `Launcher`，不挂聊天。后端通过 `host/plugin-launcher-runtime.js`
按目录加载插件 `launcher.js` 的 default `createLauncher(context)`，不依赖会话 app-server。
接口类型在 `mica-plugin/PluginLauncher.ts`；context 提供插件设置（get/set）、版本化数据、私有 `dataDirectory`、
`background` 调度、`health` 与绑定插件身份的原生 `control`，返回 `request(action,input)` 和可选 `dispose`。
无窗口后台使用清单 `desktop.background: true`。带浮窗时 `desktop.launcher.background: true` 会在启用时立即初始化后端，常驻任务最小间隔 100ms、同任务不重叠，停用时中止；
声明 `desktop.backgroundSessions: true` 的后台还会拿到 `ctx.sessions.run({ cwd, prompt, tags? }, { signal })`：
每次执行都在普通 app-server 里开一条新会话跑一轮，走与手动发消息相同的租约、模型与会话持久化链路，
不借用当前对话、也不另起模型客户端；`tags` 可选，是内置会话标签（名称或 id 均可，缺失时宿主自动新建），
会话绑定真实 id 后统一打上。宿主没有这条链路时 `ctx.sessions` 缺席，插件应禁用执行而不是降级。
`scheduled-tasks` 就是这套能力的第一位使用者（侧栏入口在 Settings 之后，任务与运行记录分开保存），
每次派发都带 `tags: ["Scheduled"]`。
`shortcutSetting` 指向本插件设置键，修改后即时撤旧注册新，空值或冲突显式报错。
`focusOnShow: false` 让浮窗出现时不取键鼠焦点（只露出来，点一下才输入），适合浏览器浮窗；
靠键盘直接操作的启动器保持默认 `true`，否则唤出来还打不了字。
停用时两端一起释放；宿主不认识搜索等业务逻辑。
后台通过可选的 `ctx.sessionList` 通知侧栏重读：会话列表数据变化后调用 `changed()`，机器清单等轻量元数据变化后把 `metadataChanged?.()` 留给宿主决定刷新路径。会话来源只认 `originMachineId`，不接受“云端最后写入者”作为归属依据。`documents` 是宿主显式提供的版本化小文档；校验、CAS、锁内写入和侧栏刷新仍由宿主负责，不开放任意 `userData` 路径。

前端 `api.launcher` 提供 `request` / `status` / `retry` / `show` / `close` / `configure` / `openPath` / `drag`
（`drag(true|false)` 开始与结束一次拖窗：窗口按系统光标跟手，页面只负责开始与结束，因为窗口跟着光标走时页面里的鼠标坐标反而不变）；
原生动作走已有私有系统 socket 的 `/plugin-launcher`，路径交给主窗口唯一的编辑器入口。
插件设置页可打开启动器；浏览器宿主用整页显示同一组件，系统快捷键与浮窗仅桌面应用可用。
声明 `webContent: { top }` 时，外壳在同一个窗口内为不可信网页提供隔离视图；窗口可调整大小、失焦不隐藏，
插件通过 `api.launcher.web` 控制导航和订阅状态：外壳按**标签页**管理视图（每页一个
`WebContentsView`、同一分区、上限 12），`openTab` / `selectTab` / `closeTab` 增删切换，状态推送是
`{ activeId, tabs: [...] }`，切换只换挂哪一个视图、页面不重新加载；网页里 `window.open` 开成新标签页。
视图持有焦点时带 ⌘/Ctrl 的按键由外壳转成 `mica:launcher-key`（`web.onKey`，不 `preventDefault`）。
`favicon(url)` 把远端图标交给外壳取回并内联成 `data:` URL（页面 CSP 只允许 `data:` 图片）。
未经声明的启动器不能操作网页视图。
macOS 浮窗只取键盘焦点、不连带唤起主应用；原生窗口策略见 `desktop.md` 的「三层边界与装配」。
这类模块同 `desktop.jsx` 一样只支持随包插件，无用户插件运行期代码加载。

`desktop` 能力只有桌面端 spawn 的 app-server 提供：`buildSpawnEnv` 注入 `MICA_PLUGIN_DESKTOP_HOST=1`（别用 `MICA_DESKTOP_HOST`，那是运行时的绑定地址），`runAppServer` 据此传 `desktopHost` 给 `HeadlessPluginHost`。CLI / TUI / `mica exec` 里没有它，依赖插件整块跳过。无人值守的一轮（`pluginTurn`，定时任务）额外带 `MICA_PLUGIN_UNATTENDED=1`：桌面能力保留，但 `askHost` 被强制关闭，`ask` 插件整块跳过——没有页面能回答，等超时只会浪费一次运行。

**入口**由清单 `desktop.entry`（`{ "entry": { "label": "Connections" } }`，可选 `placement`：`sidebar`（默认）是侧栏一行、`header` 是主区顶栏右侧的一枚图标按钮，文案进 tooltip；侧栏还可写 `position: "top"` 把应用级高频入口放在固定的 New Session 之前，缺省为 `default`）+ 插件目录里的 `desktop.jsx` 组成：`default` 导出卡片组件（props `{ api, onClose }`），可选命名导出 `summary(api)` 给入口行右侧那一行字。宿主只画一行与卡片容器（悬停/点击、浮层定位、Esc 与点外部收起都在 `renderer/src/PluginEntries.jsx`），按 id 用 `import.meta.glob('@plugins/*/desktop.jsx')` 找模块，所以**不需要在宿主里登记**。只对随包插件生效：页面是构建期打的包，`$MICA_HOME/plugins` 里没有它的模块，用户插件声明了也渲染不出入口。

同一个 `desktop.jsx` 若在清单里另外声明 `desktop.page`（`{ "page": { "title": "排期" } }`），点这一行不进浮层而是打开整页：宿主把它渲染在 `renderer/src/PluginPage.jsx` 里（盖住整窗、顶部一条 `← 返回对话` + 标题，内容是插件模块自己的组件，props 同样是 `{ api }`），`App.jsx` 用 `pluginPage` 状态承接、清掉浮层的悬停展开——时间轴、看板这类要整屏宽高的界面走这条，浮层的 320px 放不下。

整页入口的 label/icon/placement/page 均来自清单，不提前 import 插件模块；宿主用 `lazyView` 包住 `Page`（或 default），打开页面才加载并局部处理失败/重试。卡片仍要读取模块的同步 summary/card.width，但各入口独立到位即显示，不因其它插件的慢请求阻塞。

**静态整页（`desktop.page.static`）** 是用户插件唯一能做整页的方式，也让随包插件多一个「写原生页面」的选项。清单给一个插件目录内的单段目录名（如 `"page"`），里面的 `index.html` 是入口；运行时用 `readPluginPageRequest`（`mica-web-shared/app-paths.ts`）把 `/plugins/pages/<id>` 与它下面的子路径解析成「插件 id + 相对路径」，由 `plugin-page-route.js` 的 `servePluginStaticPage` 直接读文件（`resolve` 之后核对目录前缀，逐段拒绝 `..` / 编码斜杠；只 GET/HEAD，一律 `no-store`）。声明 `static` 就不再找 `desktop.jsx`；宿主在 `PluginPage.jsx` 里用同源 iframe 画同一份地址，浏览器直接打开这个地址拿到的就是插件页面本身（不是渲染层产物）。用户插件的清单由 `FilePluginLoader.readUserPluginDeclarations` 只读扫出来，启停变化时重新扫描（`server/index.js` 的 `pluginStaticPages`），静态请求不启动任何会话。页面与机读接口同源，数据走 `/plugin/<id>/api`（见「独立 HTTP 接口」）；面板里一颗 `action` 按钮回 `{ "openPage": {} }`（`PluginPanel.ts` 的动作回包 / `plugin-panels.js` 的 `applyPanelResult`）就能打开它，`pluginId` 省略时用面板所属插件。

整页是一个**真地址**：缺省 `/plugins/pages/<插件 id>`，清单可用 `desktop.page.route` 注册 `/plugins/<插件 id>/<route>`（非保留单段，路径生成与候选解析唯一在 `mica-web-shared` 的 `pluginPagePath` / `readPluginPageId`）。声明 route 后只认该 canonical 地址，不另留默认别名。运行时按随包清单、模块和启停精确核对后回同一份渲染层产物；`server/plugin-page-route.js` 补 `<base href="/">`，避免深路径下的相对资源 404。`main.jsx` 按 pathname 选 `pluginPage` 视图（`PluginPageWindow.jsx` 再核对清单并按 id 取模块），`PluginPage` 在桌面顶栏将可复制的地址与返回按钮、页面标题排在同一行。页面内切换内容时用 `api.page.setSearch(values)` 更新地址，从应用里打开时只更新顶栏显示，独立打开时连 `history.replaceState` 一起改，刷新与分享都落在同一处；`api.page.search()` 读回深链参数。插件不自己拼这段路径，也不在 `desktop.jsx` 里读 `location`。

`entry` 是**可选**的：只声明 `desktop.page`、不写 `entry` 的插件不占侧栏 / 顶栏位置，整页从配置页插件详情里那枚「打开…」按钮进（`PluginsPage` 的 `onOpenPluginPage`，由宿主按 id 现取模块并打开——`renderer/src/plugin-entries.js` 的 `loadPluginPageEntry`，所以同样只对随包插件有效）。

**输入框控件**由清单 `desktop.composer: true` + 同一个 `desktop.jsx` 的 `Composer` 命名导出组成：宿主在 `renderer/src/PluginComposerControls.jsx` 里按插件 id 挂到输入框动作区（「+」之前），props 是 `{ api, isMobile, appendText, onOpenSettings, QuickPickDialog, useHoverOpen }`。工具栏选择列表用宿主的 `QuickPickDialog`，传按钮 `anchorRef`，在工具栏内挂载时传 `portal` 避免裁切；要「悬停预览展开」就把宿主的 `useHoverOpen`（`renderer/src/hover-open.js`）接上——延迟、收起与「悬停打开的面板不抢焦点」只在那一处实现，插件不另写定时器，并用返回的 `byHover` 关掉面板输入的 `autoFocus`。`appendText` 只追加进**当前草稿**（不覆盖已输入内容、不发送），实现在 `ChatView.appendComposerText`；控件拿到的 `api.panelAction(action, values)` 与 `desktop.panel` 的动作是同一条会话级通路（`chat:plugin-panel-action`），所以插件只写一份 `ctx.desktop.panel(...)` 就能同时服务面板与输入框；`api.uploadAttachment(file)` 复用 `/api/uploads` 二进制分块上传（与「添加附件」同一目录），只把临时素材落盘、**不**插路径。与 `entry` / `page` 一样只对随包插件生效，理由相同：页面是构建期打的包。

**面板**由清单 `desktop.panel`（`{ "panel": { "label": "需求开发", "roles": ["需求开发"], "display": "modal", "shortcuts": [...] } }`）+ `ctx.desktop.panel({ view, action })` 组成：**插件给数据、宿主画出来**，所以用户插件也有。视图是纯数据（`title` / `status` / `statusBar` / `sections〔title, subtitle, text, markdown, editor, rows, items, table, fields, commit, actions〕`），宿主统一归一化（长度、条目数与字段类型）后渲染，畸形视图不会让页面崩掉。几种内容各管一种事：

- `text` 是一整段会换行、保留段落的正文（需求描述、结论），不解释 Markdown 语法；
- `markdown` 是一整篇 Markdown 正文，用**对话区那套渲染**排版（标题、列表、表格、代码块）：角色文档这类本来就是 markdown 的内容用它；与 `text` 互斥、同时给按 `markdown` 画，正文上限 8 万字符。宿主不另写一套排版；
- `rows` 是「标签 — 一个值」（`wrap` 让长句 / 长路径换行而不省略，`link` 让值可点、由宿主交给系统浏览器）；
- `items` 是一列可带按钮的条目；
- `table` 是几列并列的清单（`columns` 声明列，`grow` 让一列吃掉剩余宽度，`actions: true` 的那一列画 `row.actions`；格子是 `{ text, sub?, tone, link }` 或 `{ check: { checked, action } }`，`sub` 是同一格的第二行——地址、路径、上次连接的时间，主行照常染色、副行退一档，别把两件事拼成一行）；勾选列由宿主收窄居中，勾选切换带上行的 `key` 与 `values.check/column`，`keepDrafts` 保证切换不动表单里正在填的字；没有行的表整块不画，让插件用 `empty` 说话。

`statusBar.section` 让上下文工具栏里的状态按钮点开后落到指定分区。`display` 决定呈现形态——默认 `drawer` 是右侧 340px 抽屉、每个 section 一块 `CollapsiblePanel`（`collapsed` 决定初始是否收起）；`modal` 是盖住整窗的弹窗、**左边分区导航（复用设置页的 `SplitView` / `split-item`）、右边该分区的详情**、**高度定死**（切分区不抖）且内容在内部滚动（内容多时别用抽屉）。`open` 声明「点了入口直接执行这个动作」而不是打开抽屉——只回答一件事的面板（手机访问那张二维码）用它，点「+」菜单那一行就把动作交给插件、按动作回包弹窗，不必为一张码先摊开一整块抽屉。

有输入框的 section 用 `commit` 声明自动保存动作，宿主在输入停顿约 0.5s 后带字段值调它，设置类因此不用再点按钮；**自动提交不消费表单**——它只是把草稿同步过去，动作完成默认会按新视图把输入框归位，所以这类动作（以及任何失败后要让人改一个字再试的动作）回 `keepDrafts: true`，否则视图永不回填的输入（密码）会在停顿半秒后凭空消失。动作只回 `{ action, key?, values? }`，宿主每次动作后重新取一次视图。一个插件最多一块面板（再注册会替换）。

`roles` 是显示条件（会话角色名，空数组＝任何角色）；声明了它就要写 `requires: ["desktop"]`，但**没有** `desktop.entry` 那条「只对随包插件生效」的限制。

`menu`（默认 `true`）只管输入框「+」菜单里那一行：写 `false` 时这一行不出现，面板本身、输入框上方的快捷按钮与状态行、设置页里那枚「打开面板」都照旧——给「靠快捷按钮或设置页进去就够了」的面板用（Subagent 就是这样：派活走工具与侧栏子会话，抽屉只是偶尔看一眼）。页面在 `renderer/src/plugin-panels.js` 的 `selectPluginPanels` 里把这一位投影成 `menu`，ChatView 画「+」菜单时按它过滤；面板容器（抽屉、状态行、快捷条）仍用整份清单，不要拿这个字段去过滤它们。

`shortcuts` 是输入框正上方那排按钮，每个五选一：`action` 直接触发插件动作（不打开面板），`section` 打开面板并展开同名 section，`items` 是一组写死的子项（悬停/点击展开：「频道」→ 同步频道 / 频道设置），`menu` 的**表格**来自视图的 `menus[menu]`（`{ columns, rows: [{ key, action, cells }] }`：会话事实现算，「PR」→ 这个需求涉及的项目 / 端 / 分支，点一行就评审那一条），`openPage: true` 直接打开这个插件自己的整页（`desktop.page`，没写页面是清单错误）——常用动作、配置项与按状态变长的入口因此各走各的路，不用挤进一块抽屉。

`openPage` 与 `action` 的分界是**要不要问服务端**：`action` 是会话级动作，要经过常驻宿主（云端会话还有租约 + 整份 refresh + 落盘），点一下可能就是几秒；`openPage` 只是打开一份静态页面，数据由页面自己走 `/plugin/<id>/api` 取，宿主立刻就能开。入口只有「进整页」这一件事的插件必须写 `openPage`，不要再写一个只为回 `{ openPage: {} }` 的动作——那条路上服务端没有要回答的问题，却让按钮一直转。

按钮也可以是**运行期**的：清单写 `desktop.panel.dynamicShortcuts: true`，视图返回 `shortcuts`（`{ id, label, action?, section?, menu?, key? }`，最多 8 枚），宿主把它们画在同一排、排在清单声明的那些之后。这条路径给的是「按钮本身运行期才知道」的插件（模型在会话里现建的一排按钮、插件按项目配置给出的「当前需求」选择胶囊）；静态入口仍写清单。运行期按钮也可以带 `menu`（指向视图的 `menus[menu]`，与清单按钮的 `menu` 同一份形状）：只给 `menu` 时悬停/点击都展开那层菜单、不执行动作，适合「一颗胶囊 + 一组选项」这类随状态变长的入口。视图按钮的 `id` 必填（页面靠它认「还是那一个按钮」，也是 `shortcutStates` 的键，页面 key 带 `view:` 前缀与清单按钮分开），`key` 是点击时随动作回传的那个 `key`——一排按钮共用一个动作 id 时靠它分辨。声明了它，即使清单里一枚按钮都没有，页面也会为首屏取一次视图；没有落点（`action` / `section` / `menu` 一个都没有）或 id 不合法的按钮在归一化里丢掉。

视图按钮还能带 `preview`（`{ title, subtitle?, text?, markdown?, columns?, rows?, note? }`，与弹窗共用同一份只读内容块，表格最多 6 列 / 8 行；`note` 为完整 HTTP(S) 地址时上限按链接的 2000 字符，其余为 400）：悬停出那张**不打断对话**的轻量卡片，底部动作由宿主按这枚按钮自己的落点生成，插件不能从 `preview` 注入动作。与 `menu` 分工——`menu` 是「点行就动手」的数据表，`preview` 是「只看不动手」的摘要（产物对不对 / 服务通不通 / 构建成没成）。

按钮的外观只声明**意图**：清单与视图的 `shortcuts[].style = { icon, color, shape, iconOnly }`，`icon` 取 `PluginIcon` 那张 lucide 表、`color` 取 `accent|danger|success|warn`、`shape` 取 `pill|soft|plain`。桌面上下文工具栏用 `quickbarButtonLook()` 投影图标、标题和状态色。所有形状使用与目录、分支相同的文字按钮，普通操作使用中性色，危险、成功和警告动作使用对应的主题色。

需要「点开先看一眼」的入口不要另开一套界面：插件从 `action` 回 `dialog`（`title` / `subtitle` / `text` 与 `markdown` 二选一 / `columns` + `rows` / `note`，另加 `actions` 最多 3 颗底部按钮），宿主用共享的 ModalShell、DataTable 与 Button 渲染（`ChatView` 的 `PluginTableDialog`）。弹窗按钮点了把 `{ action: id, key }` 交回同一个 `action` 处理器，回新的 `dialog` 就换内容——所以「一段说明 + 几个做法」是一条链，不需要插件自己画页面。

动作的返回形态（页面负责建会话、摆页签、控制发送时机、弹窗排版，插件只声明意图）：`{ message }` 回一句话（显示在工具栏上方的反馈区；常驻宿主里 `ctx.ui.notice` 用户看不到）、`{ compose }` 把文本放进当前会话输入框（不发送）、`{ newSession: { prompt, role?, cwd?, confirm?, send? } }` 开一个新会话跑这段提示词（默认先弹窗让用户看见并编辑，点开始才发；`send: false` 只把提示词放进输入框、等用户按回车，指令类动作不该由插件替人按发送）、`{ dialog: { title, subtitle?, text?, qr?, columns?, rows?, note?, configure? } }` 弹一个只读弹窗（`qr` 是一段二维码，插件只给 `{ value, caption? }`、编码与静区归宿主；`text` 是会换行的正文；`columns` + `rows` 给对齐的表格，格子 `{ text, link? }`，带 `link` 的交给系统浏览器打开；三者可以单用也可以叠；`configure: { label? }` 在底部多一个打开**这个插件自己的设置页**的按钮，「还没配好」的弹窗用它把人送过去，`panel: { label? }` 同样是个按钮但打开**面板**——弹窗只回答最常问的那件事，首次部署这类细节仍留在面板里；两者之外纯展示、编辑仍回面板 section）、`{ openPath: { path, line?, focus? } }` 让宿主把这个文件在应用里打开、`{ openReview: { cwd, base?, head?, label? } }` 让宿主盖一层**整窗评审视图**：`head`（缺省取那个目录当前检出的分支）相对 `base`（缺省按仓库主分支解析：`origin/HEAD` → `main` → `master`）在分叉点上比，左边文件、右边 diff。两边都只从提交里读（`git:ref-summary` + `git:file` 的 `refs` 模式），**不读工作区、也不改会话目录**——评审别人的分支不会把评审人自己的未提交改动混进来，那个目录被清掉也不影响，关掉就回到原来的对话。`cwd` 只提供仓库位置、不是会话工作区：评审层不加载那里的文件树；面板只有 340px，插件自己的配置、随包分发的 skill 这种超过一屏的正文在那里既看不清也改不动，编辑交给宿主已有的能力。动作改到的 `ctx.sessionState` 由宿主在动作返回后补一次会话落盘，插件不用自己触发保存。

**会话菜单**由清单 `desktop.sessionMenu`（`[{ "label": "复制会话摘要", "action": "copy" }]`，可选 `icon` 按行声明线性图标（取值见 `mica-config-ui/web/pluginIcons.tsx` 的 lucide 表，省略回落到插件图标）、`position: "top"` 摆到菜单最上面、省略则排在宿主自己的项之后与删除之前、`surface: "chat" | "sidebar"` 限定只出现在其中一处（省略＝两处都出；两处共用同一份清单，过滤在 `renderer/src/session-menu-plugins.js` 里按 `surface` 做，侧栏与对话区各自传自己那一处））+ `ctx.sessionMenu.register({ run })` 组成：**菜单项来自清单、处理器来自插件注册**——右键是同步交互，不能为「有没有菜单项」去冷启动 app-server；处理器只活在插件所在进程里，页面只转发 `pluginId + action`。`run()` 可回 `copyText`（页面写系统剪贴板：插件进程里没有剪贴板，也不该为三个平台各调一次系统命令）、`message`（回给用户的一句话）与 `outcome` / `code`（`OperationOutcome`，远程客户端据此分派；归一化只认那套词表，认不出的整条丢掉）。动作要立刻返回，不要在里面等模型请求。它声明的是 `requires: ["sessionMenu"]`，**不是** `desktop`——画菜单的不一定是桌面端：桌面端画在自己的会话右键里，远程会话宿主（`app-server --session-menu-host`）把同一批动作转给控制端的菜单，两处都只要「能注册并跑一次动作」，不该连面板、桌面入口一起开放。桌面端仍保留旧调用面 `ctx.desktop.sessionMenu({ run })`，与 `ctx.sessionMenu` 指向同一张登记表；用户插件同样有。

### 前端模块的 api

整页宿主提供 `api.ui.Conversation`：插件用 `<Conversation scope="稳定业务键" visible={bool} reference={{ label, getText }} />` 嵌入完整 Mica 对话。组件由宿主绑定插件身份和会话 API，内部 lazy 复用 `ChatView`，插件不 import 宿主私有文件、不自建聊天控制器。`scope` 按插件 + 稳定业务身份归档当前会话及历史指针（运行时 `ui-state` 的 `pluginUi.conversation.*` 独立键），正文仍是普通 Mica 会话，草稿仍在共享 `drafts`；新 scope 不自动建会话，显式新建或从历史恢复，关闭/隐藏/刷新不是新建。历史显示本范围全部指针与最近 60 条会话（搜索范围有界），不删除旧记录。模型/角色/effort、工具日志、Ask、队列、中止与会话设置由同一个 ChatView 处理。`reference.getText()` 仅在用户点击时执行，结果追加到仍然可见的同一会话草稿，不自动发送；切 scope、换会话、隐藏或卸载后的迟到结果丢弃。宿主解析共享工作区节点后才挂载恢复会话，绑定按原 node 归属，不抢当前会话；插件整页开启时暂停挂载主界面缓存 ChatView，避免同 node 的重复订阅与快捷键争抢。跳出插件页打开文件/设置等先走 `page.beforeClose`，保存成功后再导航；独立页不能提供的主页面动作明确提示。

整页宿主另外提供 `api.ui.Markdown`，复用聊天视图的流式 Markdown 展示，不让插件引入第二套解析 / 排版。跨会话操作用 `api.sessions`（无 chat/stats 通道时为 null）：`open(sessionId)`（关掉插件页并在主窗口打开那条普通会话，同时把它在左侧会话树里展开、滚进视野并高亮）、`create({cwd?})`（返回尚未持久化的草稿句柄；独立插件页也能创建）、`resolve(sessionId, {nodeId?})`（定位共享 node，独立页用已存 node 提示保留运行态与草稿键）、`bind({nodeId,sessionId})`（记住真实身份并通知工作区）、`list({limit})`、`history(sessionId)`、`send({sessionId,cwd,prompt,clientMessageId?})`、`abort(sessionId)`、`status/isRunning(sessionId)`，以及 `onEvent/onExit/onQueueError/onQueueState/onRunStarted` 订阅。新草稿先以工作区 node id 作为稳定句柄，第一条消息仍经同一个 Mica app-server 绑定真实 session id，不会另起一条模型链路。宿主从共享工作区解析实际 nodeId，事件按 sessionId 对外归属并保留 nodeId / sequence，发送只透传调用方正文，不追加插件上下文。历史和运行态不是原子快照：读取前暂存事件，按 sequence / 轮次边界合并，异步队列拒绝按 clientMessageId 恢复输入；remoteRunning 属于其它进程，不能冒充可停止的本地 run。

原生桌面另提供 `api.currentTarget()`（完整页面入口）与 `api.client`：
`context()` 返回 `{ localHost }`（客户端实际本机页面地址），`readData/writeData` 访问本机插件数据，
`probe/open/local` 分别从客户端探活、复用或打开目标窗口、聚焦原本机窗口；`openWindow(url)` 打开
一个只加载 HTTP(S) URL 的普通窗口（同一 origin 复用一扇、关闭只是隐藏、4 小时不用才销毁），
不注入客户端桥。清单 `desktop.clientData: true`
显式开放插件的本机数据；宿主按本机随包清单及启停状态授权，不信任远端页面声明。
这组能力由外壳隔离的 `window.micaClient` 原生桥提供，以实际桥是否存在检测能力，浏览器里 `client` 为 null；原有 `readData/writeData/access`
仍属于页面所在运行时。Connections 在有桥的主应用窗口用客户端清单，普通 URL 窗口没有桥、使用页面所在运行时的清单；远程访问策略始终用当前运行时，不能整体替换 transport。

插件前端模块的能力就这几件，来自 `renderer/src/plugin-host.js` 的 `createPluginHostApi(pluginId, session)`：`currentHost()`（页面所在运行时的 origin）、`probe(address)`、`readData()` / `writeData(value, options?)`、`open(url)`、`access`（读改写这台机器的远程访问策略）、`action(key)`（执行清单 `actions` 里声明过的动作，宿主转给一次性插件进程 `mica plugin-action`；卡片要「真的干一件事」时用它，不要用 `writeData` 伪造一个请求位再等后端轮询，没声明的 key 会被拒绝，卡片能做的动作与配置页的按钮是同一份声明）、`session`（页面正在看的那条会话：`id()` / `sessionId()` / `cwd()`、`state.read()|write(value)|subscribe()` 读写插件自己的会话级状态（`pluginState[pluginId]`，与 `ctx.sessionState` 同一份，走 `mica/sessionState/get|set`）、`onIdle()` 在这一轮跑完时回调——模型在轮次里写下的状态只能在这一刻重读）。`session` 为 null 表示当前没有打开的会话，卡片要如实画空态。探活、数据读写、访问策略与动作必须由运行时代劳（页面读不到跨源响应、碰不到请求分派、也没有文件系统），落在 `host/plugin-host.js` 的 `plugin-host:probe` / `plugin-host:read-data|write-data` / `plugin-host:access-get|set` / `plugin-host:run-action`；数据文件统一在 `$MICA_HOME/plugin-data/<id>/data.json`，宿主不解析结构。读取返回 `{ value, version }`，缺文件两者为 null、IO 失败显式报错；读改写可带 `{ expectedVersion }`，宿主在跨进程锁内比较版本并原子替换，冲突返回 `{ ok: false, conflict: true }`，插件重读并只重放本次修改。`open` 是纯页面行为，分支在 `shell-env.js` 的 `isElectronShell`。

- 卡片宽度默认 320px，插件模块可以 `export const card = { width }` 声明更宽的（夹在 240–960）；长文编辑这类在 320 里放不下的界面用它，宿主只负责尺寸与浮层定位。
- 数据与独立文档成功写入都返回 `{ ok: true, version }`，版本在写入锁内根据实际写出的内容计算；下一次 CAS 使用这个值，不为确认版本重读整篇文档。
- 插件前端模块用到的 Tailwind 工具类必须被扫描到：`plugins/` 不在 `apps/desktop` 下，`app.css` 里用 `@source '../../.../plugins'` 显式纳入，否则插件里的间距、`group-hover/*`、`max-md:*` 一个都不会生成（表现为间距全塌、悬停不出现）。

## 界面控件只有一份

控件在 `@mica-config-ui/web`：按钮 `Button`（`variant` + `size="compact"` + `fullWidth`；`primary` 是抬起的灰底、`accent` 是实心强调，对话框主操作（确定 / 开始 / 保存）用 `accent`，行内动作用 `ghost`、破坏性的用 `danger-ghost`）、状态 `Tag`、空态 `Empty`、错误 `Alert`、开关 `Switch`、勾选 `Checkbox`（带 `mixed`）、下拉 `SelectMenu`（可 `filterable` / 分组 / compact）、日期 `DateField`（可打字 + Arco 月历）、分段 `Segmented`、数据表 `DataTable`（Arco mini，列定义 + 受控排序 + 翻页 + 窄容器退列；动态列可用 `autoWidth`，菜单行用 `onRow`）、普通输入 `Input` / `InputNumber`（onChange 接收值）与透传原生按钮属性的 `ArcoAction`、行 `SettingRow`、分组 `SettingsGroup`、折叠 `CollapsiblePanel`、`SecretInput`。基础控件统一基于 Arco；全应用由 `ArcoProvider` 和 `body.mica-arco-theme` 提供配置与主题，设置布局样式仍限定在 `.mica-config-ui` 作用域内：插件整页（`PluginPage`）与插件入口卡片（`PluginEntries`）已统一套好，面板视图本身由宿主渲染。

**禁止原生 `<select>` / `type="date"` / `type="checkbox"`**：它们的弹层与外观由系统绘制，在浮层和内嵌视图里会飘出控件、几百个选项时铺满整屏，也和旁边的共享控件对不齐；也确实存在不了的形态（多行截断的行按钮、页签、导航项）才用结构化 `<button>` + 自己的布局类，而不是重画一个按钮控件。要新控件先加到 `web/components/Ui.tsx`（或同目录的独立组件）再从 `web/index.tsx` 导出，别在页面、面板或插件里各写一套——同一应用里三种按钮高度比样式不统一更糟的是每次改都要改两处。

## 官方插件

`thread` 是可复用的任务上下文：thread 文本目录（本地 `$MICA_HOME/threads/<id>/`，云模式为 Session Service 的 thread 文档；`thread.md` 自足 + `records/` + `meta.json`，只存文本），绑定存在会话 `pluginState.thread`（thread.md 快照），`ctx.prompt.section` 每轮注入快照与操作约定；快照按 `meta.updatedAt` 保鲜：每轮 `turn:before` 检查，距今不到 1 小时不动（前缀稳定），超过 1 小时用最新 thread.md 替换（`boundAt` 保留），下一轮提示词即带新内容；binding 里记着最近一次看到的 `threadUpdatedAt`（`meta.updatedAt`）：1 小时内的轮次直接跳过这次云端读取（`turn:after` 写完记录会把 `threadUpdatedAt` 更新为当下）；工具 `thread_read` 读子文档与记录、`thread_record_write` 追加记录并刷新 thread.md 的「最近记录」索引（最近 5 条），这两个工具都以会话条件 `available` 注册（`Boolean(bindingAt(owner))`），未绑定 Thread 的会话不把它们注入工具列表，模型没写时 `turn:after` 兜底记一条（先写、失败时才回读确认是否缺失）。面板视图直接复用 `repo.list()` 里的那一条（不再对同一条 Thread 单独 `load`），列表成功但缺这条就按缺失显示、只有列表失败才回退按 id 读。快照和侧栏复用 `recentHandoff()`，从最新记录摘取依据与遗留，自动补记用本轮答复生成摘要。`thread_read` 可单独传 `query` 检索最近 100 条，返回最多 5 条片段。桌面用计划侧栏（清单 `desktop.panel.plan`，`plan.defaultOpen: false`），上次遗留与最近记录前置，正文资料折叠，记录行通过 `record` 动作打开详情并可前后翻阅，并声明 `desktop.panel.tag` 在输入框内显示 Thread 名标签（点它开/关侧栏），`desktop.panel.planTrigger: false` 所以输入框上方没有侧栏按钮；未绑定时没有侧栏与标签（`view.plan` / `view.tag` 都缺省），只在「+」菜单二级菜单里选；桌面模式选择只走输入框左下角「+」菜单 → Thread（`view.submenu` 二级菜单：列出已有 Thread + 末尾 `new` 动作「＋ 新建 Thread…」；点 `new` 宿主打开面板，未绑定视图是计划侧栏样式的新建表单（`plan.items: []`；`sections` 为说明卡 + `fields`：名称 / 目标 / 运行路径（`type: 'list'`，一行一项）/ 约束与验证，草稿值随底部 `create` 按钮经 `values` 提交），`create` 动作写库并绑定；选已有 Thread 的 `bind` 回 `openPanel: false` 只绑定不弹侧栏；入口动作成功后宿主广播刷新快捷栏，Thread 标签立即出现；已绑定时「＋ 新建 Thread…」仍在、只是禁用），CLI 用 `/thread <名字> [要求]` 命令绑定并发送（`ctx.commands.register`，桌面端不再用 turn:before 拦截 `/thread ...` 文本），`mica exec` / `mica app-server` 的启动参数 `--thread <名字|id>` 由本插件认领 `session:launch` guard 完成绑定（按 id 优先、显示名精确匹配，同名多个要求用 id；复用固定绑定规则，找不到或不匹配就抛错拒绝启动）。**绑定后本会话固定，但尚未跑过一轮时例外**：绑定只是选了一下、提示词还没带过快照时可以取消——标签带 `tag.clear` 的 ×、二级菜单多一项「取消绑定」、`off` 动作与 `/thread off` 这时真解绑并回「已取消绑定」；已经跑过一轮（会话里有了已提交的用户/助手消息）之后不能退出、不能换别的 Thread（`off` 只回拒绝、二级菜单只回显当前项 `已固定` 且不可点），要换请新开会话。宿主对角色同样锁定（`AgentRuntime.setRole` 在会话角色不是 default 后拒绝切换，输入框的 `/role`、角色选择器、Tab 与「+」菜单切换角色都按锁定处理）。存储按会话存储同一规则选后端（`createThreadRepository`：`sessionServiceEnabled()` 为真走 Session Service 的 `GET/PUT /v1/threads/:id` 文档——`{ version: 1, files }` 文本文件快照、写入带 `expectedRevision` 的 CAS、409 重读重算；否则读写 `$MICA_HOME/threads/<id>/` 目录）。见 `plugins/thread/README.md`。

`ask`（让模型把岔路口交还给用户：`ask_user` 工具 + 提问策略 prompt 段落，`requires: ["ask", "prompt", "tools", "settings", "ui", "session"]`。工具阻塞到用户点选，答案回到同一次迭代；选项可带 `prompt`（选中后作为指令回到工具结果）与 `command`（选中后当场执行，输出并进结果）。宿主能力是 `ctx.ask`，桌面端 spawn 的 `mica app-server`（`MICA_PLUGIN_DESKTOP_HOST=1`）与远程会话宿主（`app-server --ask-host`，控制端能点选项）提供；TUI / `mica exec` / subagent 派出的子会话这类没有可点界面的宿主里整插件跳过）、`todo`（进程内本轮计划，计划纪律只在 `TodoWriteTool` 描述中提供，不再注入静态 `plan` 段；中断 checkpoint 恢复保持动态回注）、`session-rename`（每轮前自动起标题）、`session-compact`（会话压缩：菜单提供「快速压缩」「快速强力压缩」「模型压缩」三个入口；前两档完全本地完成，只有模型压缩显式调用 LLM。桌面 `/compact` 默认走快速压缩；自动压缩默认在下一条 UI 消息发送前按 128K 绝对 token 阈值只清理工具结果、不写交接、不自动续跑；插件通过 `turn:prepare` 的 `contextTokens()` 与 `compactHistory`，本地 SQLite 与云端服务的选择在数据协议层，不在 UI 暴露）、`web-search`（`web_search` 工具）、`commit`（`/commit` 命令：确定性 git 分析 + 一次模型请求写提交说明 + add / commit / push；模型可跟随默认模型，也可从已配置服务商里选服务商与模型）、`computer-use`（macOS 桌面自动化，`requires` 含 `settings`：`computer-use` skill + 它打开的 `computer_use` 工具（`Tool.ts`，一次调用 = 一批步骤；没读过 skill 时定义不进每轮请求）+ runtime（AX 快照/元素树 + CGEvent 键鼠与后台 pid 定向输入 + 截图，落盘到 `$MICA_HOME/computer-use`，首次用到时 clang 编译 helper；`node desktop.mjs serve` 常驻 + 内部 `helper serve`，元素快照的 `@id` 跨命令稳定、重复 `tree` 只回 diff，截图图片块直接附在结果里）。**写命令必须经工具**：用户点「允许」后工具写一份一次性许可文件（内容是这次批准的具体命令，每条只能消费一次、2 分钟过期），随请求传给常驻运行时；`desktop.mjs` 自己校验，模型绕过工具直接 shell 调写命令会退出码 6。一批写步骤都指向同一非敏感 App 时，确认卡可授予「本次会话 / 始终允许该 App」（始终允许存 `settings.trustedApps`，敏感 App 永不记住）；输入类命令前有锁屏拒绝（`SESSION_LOCKED` 退出码 8）与用户安静期等待（`USER_ACTIVE` 退出码 7）。没有 `ctx.ask` 的宿主只留只读命令，写操作直接拒绝（问不到人就执行是更糟的降级）。截图按 `screens` 的多屏几何走：默认每块屏各截一张、第一张是前台窗口所在屏，`--display` / `winshot <app>` 收窄，坐标是跨屏全局逻辑点；权限状态显示在配置页插件详情的「运行条件」里）、`browser-control`（`browser-control` skill + 它打开的 `browser_control` 工具：动作目录来自主进程的端点文档，`packages/mica-control` 负责摊成 HTTP 请求并按会话注入归属；截图返回图片块。纪律写在 skill 正文里（网页任务优先用它，不要改用 Chrome DevTools / Playwright / osascript 驱动外部 Chrome），工具由这条 skill 门控，没读过就不进每轮请求。动作清单之外的能力走原生 `cdp` 动作（在同一受控标签页上发页级 CDP 命令，如 `Emulation.setDeviceMetricsOverride` 设视口/触摸模拟；`Browser.*` / `Target.*`、关页面、禁用 Network / Page 域被拒），不自己起无头 Chrome。另自带 Chrome 登录态同步：MV3 扩展通过仅监听 127.0.0.1:19387 的免口令本机服务做 cookie 双向增量对账，并把站点 `localStorage` / `sessionStorage` 按来源从 Chrome 单向搬进受控浏览器（页面开着时才读得到；写进同来源标签页后仅在值真的变了时重载一次；快照只在内存里，不落盘不进日志；IndexedDB / CacheStorage 不同步），扩展、安装记录与状态行都在 `plugin-data/browser-control/`，插件详情的「安装 Chrome 扩展」动作会把目录复制到剪贴板、在 Finder 里定位并打开 `chrome://extensions`；清单 `requires` 带 `desktop`（受控浏览器与同步服务只在桌面宿主里存在，配置页动作靠 `mica plugin-action` 的 ignoreRequirements 照常跑）；配置页不再有 Browser Control 一节）、`terminal-control`（`terminal-control` skill + 它打开的 `terminal_control` 工具：真实 PTY + 登录 shell 的读屏、输入、按键、等待与窗口管理；纪律同样写在 skill 正文里，交互式终端 / TUI / REPL 优先用它，一次性命令仍用 `run_shell`，不要用 osascript 驱动 Terminal.app。工具地址与归属来自 `MICA_TERMINAL_URL` / `MICA_TERMINAL_OWNER`）、`mica-server`（设置会话服务地址与唯一机器名；不填地址使用本机 SQLite，设备登记不代表远程执行）、`connections`（侧栏 `Connections`：接另一台机器上的运行时，连接清单存 `plugin-data/connections/data.json`；能力全在 `desktop.jsx`，后端 setup 是空的）、`quick-buttons`（输入框上方那排「点一下就走」的链接：`quick_buttons` 工具按**会话**整排替换按钮（最多 6 枚，`{ label, url, description? }`，给空数组就是收起），只有一种落点——打开地址（默认受控浏览器：`MICA_BROWSER_URL` 的 `POST /browser/browsers` 带 `x-mica-owner`，窗口挂到顶栏图标上；没有受控浏览器时退回系统浏览器）；`description` 就是悬停那个 popover 的正文。另有**项目配置** `<cwd>/.mica/quick-buttons.json`：静态按钮与 `selectors`（选项来自内联 `options` 或 `source` 读子目录 frontmatter），选择器渲染成输入框上方一颗 `pick-<id>` 胶囊、带运行期 `menu` 展开选项，点选把值写进会话状态的 `selections` 并在提示词「当前选择」块带给模型。按钮与选中值存会话快照的 `pluginState['quick-buttons']`，切会话就换一套。面板只为按钮来源存在（`dynamicShortcuts` + `menu: false`：不进输入框左下角「＋」菜单，也没有维护界面——建什么、换什么全由模型与项目配置决定）。`requires` 里**没有** `desktop`——TUI / `mica exec` 里工具照旧可用，工具结果把每枚按钮摊平成可读的链接，那段 prompt 只在桌面宿主渲染）、`schedule`（本地排期，与任何聊天工具无关：数据就是 `plugin-data/schedule/data.json` 里的一串任务，每条有名称、起止、颜色与 Markdown 备注，同色的任务排在同一行。侧栏 `Schedule` 开整页甘特图：工具栏改标题 / 日周月 / 缩放 / 今天 / 新增任务 / 导入导出清空，空白处点或横拖新建、拖条体 / 两端改期、点条开弹窗改名称颜色备注，滚轮缩放（锚点换算在 `gantt.ts`）、Shift+滚轮平移，别处的写入 15 秒轮询进来；模型经 `/plugin/schedule/api`（`GET /overview`、`POST /tasks`、`PATCH|DELETE /tasks/:id`，按 id 只改一条）读写同一份数据，调用纪律写在接口文档的 `guide` 里，不再分发重复的说明 skill。写盘共用同一份 `data.json` 与同一把锁：接口侧「现读 → 应用一条操作 → 带 `expectedVersion` 写、冲突重读重放」（`api.ts`），页面侧按版本比较、冲突时把这条操作重放到最新数据上（`writer.ts`），所以拖动、另一个窗口、模型同时改不会互相覆盖；接口没有 `primaryAgentOnly` 那层隔离，谁能发 HTTP 谁就能改；只读扁平 `tasks`，旧的两层数据（`plans` / `stages`）显示为空）、`scheduled-tasks`（侧栏 Settings 之后的定时执行：任务与运行记录分开存 `plugin-data/scheduled-tasks/data.json`，支持一次 / 每天 / 每周、编辑时预览下一次、暂停 / 恢复、立即运行与停止、按任务与状态筛选历史、回到结果会话；后台每 15 秒检查，超过计划 60 秒记为 skipped 不补跑，同任务不并发，认领运行前带版本 CAS 写入「运行记录 + 下一次时间」，进程退出遗留的 running 在下次启动收尾为 aborted；执行经 `desktop.backgroundSessions` 提供的 `ctx.sessions.run` 开一条普通新会话，不占当前对话）、`subagent`（派生并驱动独立子会话：随包 skill `subagent` + **四个动词一个主语**的 `subagent_*` 工具（`drive` 给活：新建 / 接管 / 追加；`inspect` 看：状态、`full: true` 的收尾视图、`view: turns|grep|transcript` 三档内容；`wait` 等；`stop` 停，`action: interrupt|close`；同一件事的不同力度用参数表达，不按实现分层摊成一排工具名——工具 schema 进每次请求的前缀，也没有另一套通用的 `session-control` 工具族），每个子会话是一个 `mica app-server` 子进程，`--parent` 写进持久化会话元数据让侧栏嵌套（`inspect` 除登记表外也读这份 `parentSessionId`：宿主重启、切过会话之后仍列得出这条会话派过谁，并读取持久化元数据里它们停在哪）；`drive` 传 `session_id` 就是接管**任意已持久化会话**的唯一入口（用户自己的会话、别处收掉的子会话都行，拒绝接管当前会话）；事件走 Codex v2 JSONL，投影在 `plugins/subagent/transcript.ts`，分层的读法在 `views.ts`；不传 `role` 时继承父会话角色，迭代/token/并发/嵌套层数都不设上限（也不写深度标记），子进程在 `onDispose` 里一路降到 SIGKILL 收掉）、`session-inspect`（只读地读**盘上任意一条**已落盘会话：`session_inspect` 走 `ctx.historicalSessions` 投影，`view: status|turns|grep|transcript|tools`，不给 id 时列最近会话；不驱动、不起进程、不占 turn lease。工具调用（参数与结果）来自同一份投影的 `toolCalls`，在宿主侧按预算截断——要完整过程、实时进度或接管继续干仍走 `subagent` 那条链路）、`ssh`（服务器清单与会话提示：面板管理认证与主机指纹；「添加到会话」存会话快照，「自动添加到会话」作为新会话初值；用户手动添加后，prompt 只告知模型已连接的机器，不提供远程执行工具）。

## 持久化形态

**改了持久化形态（会话字段、用量记录、插件数据布局、目录结构、配置键）时，同一次变更里必须删掉运行时代码里的旧解析、回退与兼容分支。** 旧形态直接拒绝，并在错误信息里说明不再支持，不写迁移、不在升级时改写用户数据。

- 会话只读 `version: 1` 且带 `messageFormat: 'pi-ai-v1'` 的快照；其它形态按损坏拒绝。
- 会话索引、统计索引这些派生数据是可重建缓存，版本变了直接重建，不迁移。
- 插件数据只读当前布局；旧文件不解析、不改写、不自动归档。

## 命令

- 命令实现放 `mica-builtin-commands/commands/`；装配放 `plugins/command-*.ts`，统一经 `index.ts` 导出。
- `/commit` 由官方插件 `plugins/commit/` 提供（TUI 里执行，可通过 `--dir` 之外的入口无参调用）。`mica commit`（CLI）与桌面右键 commit 都经 `apps/cli/src/cli/runPluginCommand.ts` 以一次性插件命令执行：只装配 `commands` / `events` / `settings` 这一层插件宿主，不建会话、不启 agent、不记账。
- 命令可以用 `CommandResult` 的 `message`（给用户看的一句话）与 `data`（结构化结果，`mica commit` 直接打印成 JSON）回报执行输出。
- `/capabilities` 管理本会话 Tools / Skills / MCP 三页签开关（运行中拒绝提交，逐项切换）。工具分组由 `mica-tools/registry.ts` 的 `TOOL_FAMILY_LABELS` 唯一定义：只认声明过前缀的工具，至少两个成员才成组。
- quick commands 另由 `apps/cli/src/plugins/commands/index.ts` 注册；新增/删除时检查两条路径与 README。
- 通过 `CommandRuntimeServices` / active proxy 注入依赖；耗时且改状态的命令走 exclusive task。
- turn 运行中是否可执行由注册时的 `allowDuringTurn` 决定；exclusive task 期间仅 status、task、agents、new。

## 工具

- `mica-tools` 是唯一 registry，产品工具优先经插件 `ctx.tools.register()`；新增工具继承 `MicaTool`，声明 schema、展示、错误格式与 `readOnly`。
- 工具行左侧的 emoji 由工具自己声明：内置工具在类里写 `icon = '📖'`，插件在 `ctx.tools.register(tool, { icon })` 里给（用户插件的纯描述工具写 `icon` 字段）。界面不再各存一张名字→emoji 的表：终端直查注册表（`micaTools.getIcon()`）；桌面渲染层在另一个进程，读的是注册表的投影 `$MICA_HOME/tool-icons.json`，由 `micaTools.publishIcons()` 打开——只有常驻宿主（`mica app-server`）写这份文件，一次性宿主（`mica exec`）那份会少掉它没装配的插件。没声明（历史消息、已停用的插件、模型调错名字）时 `mica-common/toolIcons.ts` 按工具名的语义词推断（`list*` → 📂、`ssh*` → 🖥️、`read*` → 📖），认不出来才用拼图 🧩；**不要回落到齿轮**，齿轮看起来像设置入口。新增工具时仍然要声明 `icon`，推断只是兜底。
- 工具名一律 snake_case 全小写，不保留历史别名映射。
- `readOnly` 分类受 `MicaTool.test.ts` 约束：纯查询为 true；写文件、patch、shell、kill、wait 为 false。
- 执行类工具按「跑起来 / 等 / 看」拆开：`run_shell` 只跑前台命令（≤120s）；`background_tasks(action: "start")` 启动并立即返回 id（同一个工具的 `list` / `read` / `kill` 管剩下的三个动作）；`wait_for` 每次最多观察 3 分钟，到点返回 `timeout` 而不终止任务。先检查状态、告知用户，再决定是否用同一 `wait_id` 续等。同一件事的多个动词合并成 `action`，不要为此拆出四个工具。
- `overlappable: true` 用于只是等待外部条件的工具；`parallelSafe: true` 用于有副作用但彼此独立的调用（例如 `subagent_drive`）。二者都与普通写屏障分开声明，不按工具名硬编码。
- 只在会话里注册的通用工具（`subagent_drive`、`todo_write`、`session_peers`）由真实清单与运行期目录投影进入配置页；改描述要同步对应测试。插件业务操作（例如复盘、手机页面同步）不应新增一个模型工具名：复用配置页动作、插件面板、命令或通用 `read_file` / `skill` 能力。真正装配插件的宿主关闭静态兜底，注册表就是唯一事实来源。
- 插件自己注册的一整族工具（`subagent_*`、`ask_user`）不往 `RUNTIME_TOOL_DESCRIPTORS` 里抄描述：装配过插件的宿主调 `micaTools.publishCatalog(dir)` 把注册表投影成 `$MICA_HOME/plugin-tools.json`（只收带 `group: plugin:<id>` 的工具，工具增减时同一 tick 合并重写，写盘按插件合并、不动别的宿主写的那几组），配置页 / 桌面设置页读它补目录行。读侧按 `plugins-state.json` 过滤停用插件，所以停用后不必等某个宿主再写一次。投影是派生缓存，不写迁移；没跑过任何装配插件宿主的机器上这些工具仍然缺席，那是这台机器还没装配过、不是权限问题。

### Todo

- Todo（`plugins/todo/`）是「本轮计划」，不写 session 快照。宿主只渲染、不改写模型给的状态：turn 结束既不把 `pending` 升成 `completed`，也不把 `in_progress` 退回写进数据。**显示边界也是轮次**：`resolveTodoPanel` 只在清单所属那一轮还在跑（或用户 `/todo show` 手动打开）时返回 `visible: true`；turn 正常完成即收起，中断 / 失败则保留最近清单并暂停显示进行中，下一轮开始前从 checkpoint 读回进度。desktop 从历史里的 `todo_write` 工具行投影，必须校验 `turnId` 才能避免旧计划一直挂在页面上。解析归一化、投影、显示规则唯一实现在 `mica-common/todoState.ts`，TUI 面板与 desktop dock 共用。执行期只做归一化（未知字段忽略、多个 `in_progress` 降级、超长截断），不拒绝整次调用。
- 中断后的进度必须让模型也看得见，而不只是界面：工具批次里 `todo_write` 可能已经执行、其余调用尚未提交到 provider 历史就被打断。因此 session-scoped TODO 状态统一写入 `ctx.sessionState`（`version` / `turnId` / `completed` / `items`），下一轮 `turn:before` 读回，`ctx.agent.onIterationRewrite` 以**一条 system 消息**（`<mica-todo-recovery>`，先删掉上一条再按需追加）附给模型——不写进用户消息、不改 `conversationMessages`。本地 SQLite 与云端 checkpoint 都通过会话快照的 `pluginState` 承载；不再单独写 `$MICA_HOME/todo-checkpoints`。会话归属由 `bindTodoSessionOwner()` 解析（现场取 id，resume 换会话即失效），`mica exec` 这类不落盘的宿主关掉 checkpoint（`setTodoPersistenceEnabled(false)`）。

## MCP 与 Skills

- 随包插件可声明 `mcp: true` 并提供 `mcp.ts` 的 default `createMcp(context)`：公共契约在 `mica-plugin/PluginMcp.ts`，上下文只有插件身份、绑定的 `data` 与只读设置，返回 `instructions/tools/dispose?`，工具 `execute(input,{signal})` 返回 JSON/文本。应用用 `host/plugin-mcp-runtime.js` 懒加载并缓存、按启停与退出释放，不启动会话；`host/plugin-mcp.js` 负责 stateless Streamable HTTP 与输入 schema 校验，挂在已有端口 `/plugin/<id>/mcp`。宿主只接线，不出现具体插件分支；首版与 launcher 一样只加载随包模块。独立 MCP 不再经 `ctx.tools` 重复注册或用 skill 充当接口。
- 桌面/Web 会话宿主启动时，实际可用插件端点按 `mica-plugin-<id>` 合并到 `--mcp-config`，与受控能力共存，不写用户配置；`/` 候选用同一目录且不导入模块、不握手。停用后路由拒绝新调用；已运行宿主的连接目录仍为启动时快照，重新启用需重连/新起宿主。路径在 remoteGate 之后分派，复用 Host/Origin 校验，未知 `/plugin/*` 不能回落到 SPA，分享 cookie 不开放独立 MCP。插件整页与接口不再提供工具的能力见下面两节。
- `mica-mcp` 管理 `settings://config` 文档里的 `mcpServers` 生命周期；读取时展开 `url` / `headers` 里的 `${VAR}` 与 `${VAR:-默认值}`，`command` / `args` / `env` 不展开。
- 会话能力目录（`mica/capabilities/get` 的 `mcpServers`）由 `micaMcp.catalog()` 合并三处：用户配置、会话自己的 `--mcp-config`、已连上的 server。桌面端把受控浏览器 / 终端挂进 `--mcp-config` 而不写用户配置，漏掉第二处界面上就看不到也关不掉它们。
- MCP 工具名由 `mcpToolNamePrefix()` 生成；按 server 关闭时用前缀匹配，断开/重连失败同步清理并刷新 registry。
- headless 显式初始化/关闭 MCP，支持独立配置与超时参数。
- 重连一个 MCP 只替换该服务的成功工具快照；另一服务 tools/list 临时失败不能撤掉它的工具。受控 browser/terminal 门面将声明的 timeoutMs 加传输余量作为 socket 预算（至少 30s），SDK/HTTP 取消一路传到 socket；取消和超时都要显式结算 Promise 并销毁请求，不能只依赖 Bun 的 node:http error 事件。
- skills 只扫描解析缓存、不执行；扫描 `$MICA_HOME/skills` 与项目 `.mica/skills`、`.agents/skills`、`.deveco/skills`、`.agent_context/skills`；未设 MICA_HOME 时额外共享 `~/.agents/skills`、`~/.config/deveco/skills`。插件注册的内置 skill 与磁盘 skill 合流在同一份 `getLoaded()` 里（`registerRuntime` / `clearRuntime`），磁盘同名优先；`parseMarkdown` 是内嵌 SKILL.md 取元数据的唯一入口。
- skill 是含 `SKILL.md` 的目录；内容不能覆盖安全规则、系统指令和当前用户请求。
- 联网：`web_search` 由 `plugins/web-search` 提供（设置 `searxngUrl` → `SEARXNG_URL` → `http://127.0.0.1:8080`，实例须开 JSON，结果缓存 5 分钟）；`web_fetch` 是内置工具。
- 最新、官方、API、价格、法规这类可变事实先联网查证；无法查证时明确说明。

### 独立文档与隔离页面资源

随包插件可声明 `web: true` 并提供 `web.ts` 的 `default createWeb(context)`；契约在 `mica-plugin/PluginWeb.ts`。上下文仅含身份/版本、数据与配置根、只读设置及随包清单元数据，返回固定 `queries` 目录与可选 `dispose`。应用运行时懒载、合并初始化并按启停/退出释放，固定托管 `GET /plugins/<id>/api/<query>`；前端只通过 `api.web.read(query, params, { signal })` 访问，不另开 `/api/invoke` 别名。读取前后复核授权，参数/并发/时间/序列化后字节预算受限，超时/断连传取消；查询须配合中止并自行缓存有界投影，GET 不做维护写入。命名空间在 remoteGate 后过 Host/Origin，未知路径 404、不作 SPA 回退，不开放 share-cookie/CORS；该接口不是 Node 代码沙箱，也不替用户配置任何外部反向代理或隧道。冷读优先安全持久派生快照、过期先回旧值再后台刷新，缓存仅由既有状态发布写入；Web 不返回健康原文、真实 cwd 或非固定任务名，工作区与非固定任务仅暴露稳定摘要。

前端 `api.documents.read(key)` / `write(key,value,{expectedVersion})` 使用现有 plugin-host 数据通道的可选 `key`，落在插件 `documents/<key>.json`（6 MiB，严格损坏检查、路径标识校验、CAS 与原子写）；无 `key` 的 `data.json` 保持 256 KiB。整页 `api.page.beforeClose(handler)` 可在返回前等待保存，`false` 保持页面。

持有精确正文和版本的页面可传 `api.documents.read(key, {ifVersion})`：宿主读取并验证同一份文件，非空版本相同只回 `{unchanged:true, version}`，不相同或缺失则照常回 `{value, version}`。这是 RPC 的条件响应，不是 HTTP 缓存；仍走现有授权和 `no-store`。不影响无条件读、headless API 或写入的 CAS。

`api.documents.version(key)` 经 `plugin-host:data-version` 只返回 `{version}`，与 read/write 的内容哈希一致，缺失为 null，损坏与读取错误显式上报；用于跨窗口更新检查，不能为取版本反复向页面传输全文。存储层仍需读取字节核验内容版本，不能把这个接口称为纯 stat 查询。headless 的 `ctx.data.documents.version(key)` 使用同一实现。

### 独立 HTTP 接口

随包插件声明清单 `api: true` 并提供 `api.ts` 的 `default createApi(context)`，就是给模型与任何 HTTP 客户端的一份**接口文档**（契约 `mica-plugin/PluginApi.ts`）。宿主把 `/plugin/<id>/api` 挂在应用现有端口：根路径直接回插件给的 `description` / `guide` / `endpoints` 文档，其余子路径按 `GET/POST/PATCH/PUT/DELETE` 与 JSON 体交给 `handle(request)`（method、已解码校验的路径段、query、已解析 body、signal）。成功回 `{ ok: true, data }`；插件抛 `PluginApiError(status, code, message)` 决定失败回包，其它异常统一 500 且不透出内部信息。请求/响应字节、查询串、并发与 30 秒时限由宿主兜住，超时/断连经 signal 传到插件。路由必须在 remoteGate 与独立 MCP **之前**分派（MCP 接管整个 `/plugin/*`，排在后面就轮不到），沿用 Host/Origin 校验，分享 cookie 不开放，只跑在应用运行时里，不占新端口、不启动会话。说明接口怎么用的**入口就是接口根路径的文档**（不再有清单 `uriApis` / 输入框「API 文档」一类）：Schedule 走这条路，工具 `schedule` 已删除，也不随包发 skill，能力只剩 `api.ts` 端点，调用方先读根路径返回的 `description` / `guide` / `endpoints`，再照它调 `/plugin/schedule/api`。

随包插件可提供 `web-build.mjs`，桌面 `apps/desktop/scripts/plugin-web-assets.mjs` 通用构建到 renderer 的 `plugin-web/<id>/`，开发临时产物在 `temp/plugin-web-dev/`。此静态目录支持 CORS 供 opaque sandbox 加载，宿主 API 不开放。页面里的编辑器不另建运行时：配置页与文件视图都用 monaco（桌面本地包 / 配置 Web CDN），主题色在各自的 monaco 主题表里镜像 `--color-*`。

用户插件同样能开这个口，入口是插件目录里的 `api.mjs`（或 `api.js` + `package.json` 的 `type: module`）。`server/index.js` 按 `readUserPluginDeclarations` 的清单把 `user.<id>` 与磁盘 loader 一起交给 `createPluginApiRuntime`，所以 `manifests` / `loaders` 两个参数都允许写成函数、每次判断现算（装一个、停一个立刻生效）。用户插件的模块拿不到宿主那份 `PluginApiError` 类，宿主因此也按形状认它的失败回包：`status` 是 4xx/5xx 整数、`code` 是小写标识、`message` 是要回给调用方的那句话（`plugin-api-runtime.js` 的 `structuredPluginFailure`）。`context.configDir` 是给「页面与会话共用一个插件数据目录」准备的 `$MICA_HOME`，宿主不解析那份布局。

插件工具通过 `ctx.tools.register()` 注册时，由 PluginManager 自动注入 `group: { key, label }`（插件 id 与清单名称），宿主传给工具 registry。会话能力与默认能力列表按插件归组，只提供整组开关；工具详情的开关同样作用于整组。
