# mica-config-ui

配置页 `ConfigWebApp` 的可选 `actionCwd` 指定发起插件动作的工作区；`runPluginAction(id, action, values, cwd)` 经 HTTP / IPC 与一次性 CLI 原样传入。缺失时不从配置服务进程推断目录，插件决定是否需要工作区并给出提示。

清单声明 `requiresSavedSettings` 的动作先确认共享表单已保存，不再传草稿。`readPluginStatusRows(id)` 只读取该插件声明的状态值；声明了 `live` 行的已启用插件在详情可见时用它刷新，不重新加载设置。

配置页（Mica Config）的**唯一一份实现**：页面组件、数据动作与共享类型。两个宿主都用它，区别只在「谁提供数据、谁来渲染」。

- **浏览器宿主**（`apps/config-web`）：Bun HTTP 服务托管页面产物（`bun run build:config-web` 生成内嵌资源），页面走同源 `/api/*`。
- **桌面宿主**（`apps/desktop`）：运行时把数据动作暴露成 IPC（`config-web:invoke`），renderer 直接渲染页面组件——不起 config-web 子进程，也没有 iframe。设置页因此永远读写**页面所连那台运行时**的 `$MICA_HOME`：切到另一台服务器后，改的就是那台的配置。

## 目录

```
index.ts                 Node 侧入口：数据动作、路径工具、共享类型（浏览器宿主用）
src/shared/types.ts      页面与数据层共用的类型
src/server/
  actions.ts             浏览器宿主的数据动作与入参校验
  details.ts             浏览器宿主的 MCP / Skills / Roles 操作
  sessions.ts            浏览器宿主的会话读取、校验写入与缓存
  plugins.ts             插件页数据（官方 + 用户插件、启停状态、设置项与日志路径），两个宿主共用
  providerTest.ts        服务商配置的「测试连接」（一次真实的最小模型请求），两个宿主共用
  configFiles.ts         settings://config 读写与校验
  paths.ts               $MICA_HOME 下的各路径
  conversation.ts        history → 可读对话项
  contextBreakdown.ts    history → 上下文逐条明细与类别汇总（运行时文本、图片与消息结构估算）
  sessionAnalysis.ts     history → 上下文占用分解与最近请求工具定义估算
  capabilityDefaults.ts  能力默认值（config.capabilityDefaults）的读取与写入
  sessionView.ts         两端共用的会话详情、对话分页与 Context 计算
web/                     页面组件（React）
  index.tsx              宿主入口：ConfigWebApp / setConfigWebClient / setConfigWebEditor
  api.ts                 数据源接口 ConfigWebClient + 模块级注册与转发
  actionClient.ts        共享客户端方法，把页面参数交给宿主传输
  editor.ts              编辑器接口与注册（默认给一个朴素文本域兜底）
  contextView.ts         上下文分解 → 桌面悬浮卡和会话详情共用的分类、占比、工具定义与差额提示
  App.tsx styles.css 等  页面本体
```

## 在宿主里怎么接

```ts
setConfigWebClient(myClient)   // 见 web/api.ts 的 ConfigWebClient
setConfigWebEditor(MyEditor)   // value/language/readOnly/reveal/onChange，见 web/editor.ts
render(<ConfigWebApp />)
```

- 宿主里要开一块「整页」时用 `PageFrame`（`title` / `description` / `path` / `actions` + 可滚内容区）：设置页各页签都用它，别自己再拼页头与滚动区，否则同一个应用会出现两种页头高度。
- 宿主可以带 `initialSection` / `initialPluginId` 决定打开时落在哪一页（桌面端设置按钮进 config、插件菜单进 plugins 的某个插件详情），带 `onClose`（`closeLabel` 改文案）时侧栏顶部出现「返回对话」；浏览器宿主不传，导航完全由地址栏 `?section=` / `?plugin=` 驱动。
- **Appearance**（主题：跟随系统 / 浅色 / 深色）由宿主注册的主题能力提供（`setConfigWebThemeHost`，见 `web/theme.ts`）：桌面宿主存运行时 ui-state，浏览器宿主存 localStorage；页面（`web/pages/AppearancePage.tsx`）只展示与转发，点卡片立即生效。没注册时侧栏不出现这一页。
- **Network**（网络代理，`web/pages/NetworkProxyPage.tsx`）：本机设置，三选一——关闭（直连，与没有这个设置时完全一致）、自动（跟随系统代理，读 macOS 网络里的 HTTP/HTTPS 代理）、手动（填一个 HTTP 代理地址）。存 `$MICA_HOME/settings.sqlite3` 的 `network-proxy` 行，不随账号同步也不进配置文档；只作用于 Mica 自己的出网请求，本地/私网地址始终直连，切换后下一个请求即生效（运行时按 settings.sqlite3 的修改时间刷新）。一次真实变更写盘成功后，页面用 `DialogHost` 询问是否重新加载当前页面，让已有连接按新出口恢复；一次编辑只问一次，取消不会回滚已保存的设置。
- 插件目录的图标来自清单的 `icon` 字段：`web/pluginIcons.tsx` 的 `resolvePluginIcon` 先查 `web/pluginIconAssets.ts` 的整彩 SVG 资源表（`mascot-*` 无底色贴纸（矢量描边）/ `mascot-tile-*` 带底板原稿（暗色主题备选），`PLUGIN_ICON_TILE_DEFAULT` 一键切默认形态；源文件 `web/icon-assets/*.svg`，`?raw` 内联成 `data:` 图片），再查 lucide 线性表 `PLUGIN_ICONS`，都未登记回落默认方块图标。官方插件默认用 `mascot-<插件 id>`（`scheduled-tasks` 保留 lucide 线性图标）；会话右键菜单里插件项的线性 `icon` 与核心入口（如「+」菜单的「切换角色」）走同一个 `PluginIcon`。16px 及以下默认共用 `compactIcons` 线稿。`<PluginIcon variant="brand" />` 在「+」菜单插件入口及角色选择器中保留彩稿，普通线性图标不受影响。`variant="catalog"` 仅在插件卡片与详情页将透明 SVG 的描边减细 20%，保留带底板原稿的线宽。新增彩稿时需同步登记相应线稿。

- `createConfigDataClient` 把页面方法的参数组合成具名对象。浏览器宿主的 `http-client.ts` 和 Bun 服务端共用 `apps/config-web/src/httpRoutes.ts` 中的 HTTP 方法、路径和会话视图，页面使用 CDN 版 monaco。
- 桌面宿主用 `apps/desktop/src/renderer/src/config-web.js`（`config-web:invoke`）+ 应用自带的本地 monaco（`config-web-editor.jsx`）。

插件设置里的动态 `select` 由 `optionsAction` 实时取候选，并在末项提供 `createAction` 的「新建」。桌面配置页与独立 Config Web 都走同一条插件动作通道；新建成功后重新取列表，由用户再明确选择目标值。

## Capabilities 与提示词控制

默认能力目录合并磁盘技能与插件索引中的 `defaultInject`。声明 `default-inject: false` 的技能初始关闭，用户打开后用 `enabledSkills` 保存选择。界面仍按生效的 `disabledSkills` 展示和提交开关。

`ConfigWebApp.capabilitiesRuntime` 是可选的会话适配器（`read()` / `setSelection()`）：桌面宿主绑定当前会话的 `mica/capabilities/get|set`，页面显示真实工具、完整入参 schema、技能归属、插件贡献及完整系统提示词。默认配置目录还会合并静态插件清单、清单技能与已发布索引；未运行的任意动态插件工具需要在当前会话加载后查看。

Tools / Skills / MCP 的开关写 `settings://config#capabilityDefaults`（有会话宿主时写该会话）。Skills 的开关是「默认注入」：关掉只是不进 system prompt 的 skills 索引，输入框 `/` 仍列出全部 skill，显式点名时 `skill` 工具仍能加载；工具与 MCP 的开关才是停用。Plugins 与提示词控制页签的开关、正文覆盖与段落顺序写全局 `settings://prompt-controls`，下一轮生效；默认 system 只读，其他基础段落与插件段落可按来源关闭、编辑、查看原文或恢复原文。正文与顺序自动保存，失败草稿在当前页面内存中跨设置导航保留并可重试；会话草稿绑定编辑时的目标，跨组件写入按目标串行。

Plugins 贡献页列官方与用户插件；宿主内部 `builtin.*` 能力在 Tools / 提示词控制中直接呈现。
工具与技能来源用插件显示名，内置工具标「内置」。当前会话已确认某插件没有提示词贡献时，
不显示无效的注入开关；没有会话宿主时仍可提前设置插件级开关。

`ConfigWebClient.readPromptControls()` / `writePromptControls(controls)` 由两宿主调用同一存储实现；HTTP 为 `GET/PUT /api/details/prompt-controls`，PUT 参数 `{ controls }`。提示词控制是单列列表：一行一段，拖动把手改顺序、行上开关决定是否注入、展开后编辑正文（`web/components/PromptControlsPanel.tsx`，排序落在 `PromptControls.order`）。段名优先使用注册时的可读 `label`，来源优先取当前会话快照中的 `pluginName`；宿主内置能力只显示段名，避免把 `builtin.*` 内部标识作为插件名称展示。独立 config-web 没有当前会话适配器时，插件级注入开关与正文覆盖仍可用，只是读不到动态正文。

## 只在桌面宿主出现的章节

`web/App.tsx` 的 section 白名单与 `web/layout/Sidebar.tsx` 的条目按宿主能力区分。受控浏览器与终端已经改成官方插件（`browser-control` / `terminal-control`），不再占配置页侧栏：插件页（含插件自己声明的动作与状态）由两个宿主共用，不受能力门控；桌面服务地址与会话归属由运行时注入插件进程。

## 约定

- [Web 组件规范](../../agent/ui.md#web-组件规范桌面设置页插件共用)：优先用共享 Arco 适配器。`SettingRow` 左名右值，纯文本 `hint` 是可聚焦的说明图标，交互节点与错误仍显示在控件下。`MenuSubmenu` 通过 Arco Dropdown 将触发行 `children` 和 `droplist` 连接；受控开合通过 `popupVisible`、`onVisibleChange`，省略 `droplist` 时只呈现触发行，供手机下钻使用。

- 共享折叠用 `useBodyAnimation(open)`。解构 `mounted` 与 `foldProps`，条件挂载 `mounted` 的内容，将 `foldProps` 展开在过渡 `grid-template-rows` 的外层，`open` 直接控制展开类名。复用 `SelectionRail` 做页签和筛选选中态。各宿主的时长与减少动态效果规则见[动效规范](../../agent/ui.md#动效)。

- 共享入口 `@mica-config-ui/web` 导出 `Modal`（`title` / `onClose` / `children`，可选 `wide` / `portal`），供宿主和插件复用 Arco 弹窗的焦点锁、嵌套 Esc 与关闭后的焦点恢复；窗口内确认也使用这一份组件。

- `Segmented` 的 `variant` 支持默认 `segmented`、紧凑单选 `radio` 和图文选项卡 `cards`；`options[].label` 可传 ReactNode。三种布局复用同一个 Arco Radio.Group 的受控值、键盘与禁用行为，卡片只改共享样式，不在业务页面重画单选控件。未传 `variant` 时保留现有分段外观。

- **Roles**：内置 `default` 以「默认系统提示词」展示，只读、可复制，不可创建同名覆盖、编辑或删除。自定义 Role 编辑的只是追加正文，紧接默认正文且同属系统提示词。会话详情优先使用历史存档；没有记录时只展示当前默认正文与 Role 的参考，不写回快照。

- 业务表格统一走 `DataTable`（Arco Table `mini`），调用方提供 `columns`、`rows` 和 `renderCells`。`onSortChange` 只回传排序键；`pageSize` 启用分页，`pageSizeOptions` 提供每页条数选项。插件动态列用 `autoWidth`，行事件交给 `onRow`。`Alert` 接收可选 `action`、`compact`（浮窗无额外外边距）。
- `ArcoTooltip` 直接导出 Arco 的文本提示控件，沿用共享主题；带操作的内容使用 `ArcoPopover`，不放进 Tooltip。
- Web 基础控件统一基于 Arco Design React：共享 `Button` / `Switch` / `Checkbox` / `Tag` / `Alert` / `Empty` / `Segmented` 保留业务接口；`SelectMenu` / `DateField` / `Modal` / `DataTable` 分别适配 Arco 的下拉、日期、弹窗、表格，普通输入从共享入口导入 `Input` / `InputNumber` / `Select`（`onChange` 接收值而非 DOM event）。设置页、桌面内嵌界面和插件复用这一套；保留 `PageFrame` / `SettingsGroup` / `SettingRow` 与原有布局。完整 App 使用 `ArcoProvider`，普通工具栏动作用透传原生属性与 ref 的 `ArcoAction`（`appearance` / `tone` 控制 Arco 类型与状态，`iconOnly` 使用 Arco 的纯图标尺寸与零内边距，双轴居中；文字动作继承宿主字号和中性色；富内容悬浮卡片使用共享 `ArcoPopover`；动作菜单用 `MenuList` / `MenuItem` / `MenuSeparator`（统一表面与行尺寸，支持方向键、禁用项、选中与危险状态，`onClose` 处理 Esc / Tab），级联定位与展开复用 `MenuSubmenu`）。`arco-settings.css` 按需载入样式，将现有主题映射到 `body.mica-arco-theme` 与 `.mica-config-ui`，不引全局 reset；原生开关几何与交互状态由 Arco 自己绘制，Portal 继承同一份主题。

- **样式必须限定在 `.mica-config-ui` 容器内**：`web/styles.css` 把全部规则放进 `@scope (.mica-config-ui) { … }`，自定义属性也定义在容器上而不是 `:root`。桌面端把它当普通视图内嵌渲染，规则不能泄漏到应用其余部分，也不能被应用的同名变量覆盖（应用用 `--color-*`，这里用 `--bg/--panel/--text`）。新增样式沿用这个作用域，不要写裸标签选择器到作用域之外。
  - **页面级的根高度链归宿主**：`html/body/#root { height: 100% }` 这类规则**不要**写在这份共享样式里。宿主的样式表（`apps/desktop/.../app.css`）装在 `@layer base`，而这份是后加载的无层级样式，同优先级下必然把它顶掉——桌面端移动端的根容器高度（`--vvh`，软键盘避让全靠它）会因此静默失效，表现是手机上输入条留在键盘下面。整页托管这份页面的浏览器宿主自己写：`apps/config-web/web/src/host.css`。
- **页面不自己读数据**：所有数据操作都经 `ConfigWebClient`，宿主实现传输层；宿主没注册时页面会明确报错，不静默降级。
- **宿主的数据访问**：`apps/desktop/src/host/configWebData.js` 直接读写当前运行时的 `$MICA_HOME`，浏览器宿主通过 `details.ts` 使用 MCP、技能与角色运行时。两端的会话展示逻辑都在 `sessionView.ts`，浏览器宿主的会话缓存与校验写入由 `sessions.ts` 负责。
- **插件页两端共用 `src/server/plugins.ts`**：它要同时认识官方插件（清单在仓库 `plugins/`，编译进产物）与用户插件（`$MICA_HOME/plugins` 下的目录），自己抄一份扫描逻辑必然对不上。桌面宿主直接引用该模块。
- **服务商配置支持四种协议**：`openai_chat_completions` / `openai_responses` / `anthropic_messages` / `google_generative_ai`。表单选项与本地校验共用 `mica-config/providerProtocol.ts`，文案由 `web/labels.ts` 显示；修改或保存原生 provider 不会把协议替换回 OpenAI。
- **服务商的「测试连接」同样只有一份实现**（`src/server/providerTest.ts`）：它和插件试连用同一个执行器 `probeModelConnection`，四种协议都经 `PiModelClient` 发送。请求必须在宿主里发（页面直连服务商会被 CORS 拦住），入参是页面当前填的地址 / Key / 协议 / 第一个模型，改完不用先保存。
- **插件设置在插件页内编辑**：字段来自清单的 `settings` 声明，值读写 `$MICA_HOME/plugin-settings/<id>.json`（`mica-plugin/PluginSettings.ts`），写盘走 `writePluginSettings` 动作、沿用 `useAutoSave` 的自动保存约定。声明了 `llm` 的插件由 `web/components/LlmSettingsSection.tsx` 渲染模型接口面板（「跟随默认模型」开关、服务商与模型下拉、测试连接），桌面端的会话设置复用同一个组件并通过 `overrides` 显示逐字段的「跟随默认」。插件详情展示清单 `documentationUrl` 提供的 HTTPS 文档链接，并给出今天的分片日志路径，方便排查。
- **磁盘上的路径是可点的**：日志这类真能打开的文件用 `web/components/PathLink.tsx`，单击选「在 Finder 中打开 / 在 Mica 中打开」，⌘ / Ctrl 点击直接进编辑器——与对话区路径链接同一套手感。两个动作都是宿主的可选能力（`ConfigWebClient.revealPath` / `openPathInEditor`），宿主没有哪个就少哪个选项，都没有时退回纯文本（浏览器宿主没有窗口可开）。仓库里的相对路径（官方插件的 `location`）不做成链接：装好的应用里那个路径不存在。
- **会话投影**。`sessionView.ts` 根据读取的快照生成详情、分页和 Context 结果。四种协议的历史统一是 pi-ai `Message[]`，`conversation.ts` 复用轻量的 `PiHistoryNormalizer`，不再读取旧 OpenAI wire history；thinking 只向 Context 投影可读摘要与签名长度，不把签名传给页面。`contextBreakdown.ts` 识别 `toolCall` / `toolResult` / `thinking`，估算时排除本地 timestamp、API 身份和 usage 字段。Context 的工具定义只消费快照记录的 `lastToolSchemas`，按「其它工具 / MCP server / 工具」下钻，MCP 子项不重复计总量；没有记录时显示「未记录」，不从当前工具注册表补齐，且 compact 后注明最近请求数据与当前快照不完全对应。当前占用由 `currentContextUsage(snapshot)` 提供。提示词与工具定义分别计入一次，带符号的差额表示总量与分类估算之差。类型导入必须写成 `import type … from '@packages/mica-agent/core/Conversation.js'` 这种**关键字形式 + 具体文件**，不要引入整个 agent 包及其 prompt 资源。
- 配置页 Sessions、桌面会话详情与上下文弹窗共用 `web/components/SessionDetailView.tsx`，提供对话记录、Context 分析、耗时、系统提示词和原始 JSON 编辑。桌面统计页另提供用量页签。
- 日常源码改动不构建、不重启。用户要求构建配置页时运行 `bun run build:config-web`，生成 `apps/config-web/src/server/generatedStaticAssets.ts` 后再验证内嵌产物。
