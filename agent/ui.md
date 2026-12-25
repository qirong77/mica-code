# UI 规范

## Web 组件规范（桌面、设置页、插件共用）

**先看 `@mica-config-ui/web`，再看 Arco，最后才自己写。** 共享组件已覆盖的交互直接复用。缺能力时先扩展 `packages/mica-config-ui/web/components` 中的适配器，按需加载 Arco 样式到 `arco-settings.css`，不引入全局 reset。页面只组织内容、数据状态和业务动作，不重新实现焦点锁、浮层定位、碰撞检测和悬停计时。新增自定义交互要在这里注明标准组件无法覆盖的需求并补测试。

| 场景 | 使用入口 | 责任边界 |
| --- | --- | --- |
| 提交、取消、危险操作 / 工具栏图标 | `Button` / `ArcoAction iconOnly` | 主操作用 `accent`。图标按钮有可访问名称；禁用不改变尺寸。 |
| 录入、鉴权、数字、开关 | `SettingRow` + `Input` / `SecretInput` / `InputNumber` / `Switch` | 字段名、说明、报错归行，校验与保存归页面。 |
| 值选择 | `SelectMenu` / `Select`、`Segmented`、`Cascader`、`DateField` | 同一字段的层级值才用级联选择器。不要用它执行菜单命令。 |
| 命令及下一级命令 | `MenuList` / `MenuItem` / `MenuSubmenu` | 共享行复用 Arco Button；`MenuSubmenu` 用 Arco Dropdown 负责触发、挂载、翻转和避让。缓存与异步结果由调用方管理。 |
| 提示、说明、对话框 | `ArcoTooltip`、`ArcoPopover`、`Modal` | 被动提示用 Tooltip；可点开的字段说明用 Popover。Esc 先收最上层，再退回父级，禁止第二套 Tab 陷阱。 |
| 内容与状态 | `PageFrame`、`SettingsGroup`、`SessionTabs`、`DataTable`、`Alert`、`Empty` | 页面控制布局，不覆盖基础控件的高度、选中或禁用行为。 |

### 字体、间距与层级

- 桌面和设置使用同一系统字体栈。页标题 18/600，分组和弹窗标题 16/600，字段 14/500，列表和紧凑搜索 13，辅助说明 12，时间、来源、计数 11。技术标识才用等宽，数字计数用等宽数字。移动端可输入文字至少 16px。对话正文、代码编辑器、终端保留自己的阅读设置。
- 间距按 4px 递进：说明与控件 4，同行元素 8，紧凑组 12，分区 16，常规表单行与卡片水平内边距 20，内容左右边距 24。窄屏内容、卡片左右各 12。卡片取 `--card-bg`，亮底将 `--panel-muted` 向画布混合，不同时冲淡控件、描边与选中态。
- 输入值用正文色。占位说明用 `--mica-arco-placeholder`、400 字重，桌面/设置/Portal 同源；按主题核对画布、填充底、侧栏搜索底至少 4.5:1。不可用值仍用 `--color-text-4`，不要靠整框透明处理。
- 一级、二级菜单均为 28px 行高、13px 文字、16px 图标槽、8px 间距、4px 行圆角。无图标的同组项也保留图标位；二级菜单首项对齐父项，不继承挂载位置的 `font`。触屏下钻列表按移动端规范。模型/推理强度双栏预览、光标补全、可拖动列表与移动端底部面板只自定义标准组件未提供的交互。
- 验收：浅色/深色与其他主题，普通和窄容器；空值、已填、禁用、报错、长名称；键盘、鼠标与点按。检查实际 DOM 的字号和行高，不能只看 Arco 外壳的样式。共享规则补在 `appearance-tokens.test.ts`、`ArcoSettings.test.ts`、`noNativeControls.test.ts` 和对应交互测试。

## 主会话区的块（统一左轨）

- 主对话流中，用户气泡和助手正文不加左线。通知、命令回执、重试、长回复摘要、压缩检查点和历史加载提示都用 `.chat-block`。普通行复用 `renderer/src/SessionBlock.jsx` 的 16px 图标槽与正文槽；需要折叠、重试或独立操作的行在外层复用 `.chat-block` 和 `data-tone`，不要把线挂在会折叠的正文上。
- 颜色只由 `data-tone` 决定，取值 `info / running / success / warning / error`（`SESSION_BLOCK_TONES`），定义在 `assets/app.css` 的 `.chat-block[data-tone]`，走既有 `--notice-accent`。`running` 用中性灰而不是主色：浅色主题里 `--color-accent` 与 `--color-info` 同值，用主色会让「进行中」和「提示」长得一样；「在跑」由图标自转表达。
- `main-chat.css` 在 `.chat-transcript > .chat-block`、`.chat-thinking-main`、`.chat-status-dock` 共用一条绘制规则：2px 圆头，圆心 `--chat-marker-x`（4.5px），语义色与 `--color-line-soft` 各占 50%。摘要生成中、失败、展开和收起都保留左线，不再叠加横分隔线或用户气泡色带。窄屏的提问导航和正文共用 `--session-gutter`，刻度不覆盖左线。
- 输入区的 Ask 卡保留独立识别色 `--color-ask`，排队行是未发出的用户消息，两者不加状态线。
- 主对话输入卡聚焦时仅用 `--color-line` 略微加强原有 1px 中性描边，不加主题色光圈，不改变卡片阴影。模型、菜单等操作的键盘焦点仍由控件自己显示。
- 插件往主会话写回执只走 `ctx.ui.notice`。`SessionNotice.jsx` 适配通知数据；`SessionBlock.jsx` 中 `SessionReceipt` 负责文本与详情，`SessionBlock` 负责图标、标题和操作，`SessionBlockFrame` 是折叠行也共用的外框。`api.ui.SessionBlock` 只在插件整页和浮窗本地呈现，白名单为 `tone`、`title`、纯文本子内容和 `details`。不要用插件名、文案或插件传入的类名决定配色。
- 改动这一片之后用 `apps/desktop/scripts/ui-forms/` 的单页基线过一遍（形态清单见该目录 README），别只看当前这一种状态。

## Ink

- `mica-ui` 只管组件/store，runtime 经 `MicaUiRuntimeBridge` 映射。
- Ink stdin 到 `parse-keypress.ts` 前保留 Buffer；Alt 两种编码都要支持。
- 编辑撤销/重做历史保存在组件 ref；`displayContent` 只改展示。
- 工具行占一行（`wrap="truncate-end"`），思考整段折行。

## 配置页

- `mica-config-ui` 是唯一实现：config-web 用 HTTP 托管，desktop SettingsView 直接嵌组件，不起 iframe 或子进程。
- 两个宿主都整页打开：桌面端点左下角设置按钮、左上角插件菜单，都以覆盖整窗的一层渲染 `<App>`（`section` 定位到 Config 或 Plugins、`pluginId` 定位到插件详情，`onClose` 渲染左上角返回）。页面内导航由侧栏切换，不做弹窗内嵌。
- 桌面端设置侧栏的 Sessions 组里有一项 `Stats`，点开后在右侧内容区显示用量全景，与别的页签同一套形态。统计页仍由桌面宿主渲染（`SettingsView` 以 `statsPage` 注入），不复制进 `mica-config-ui`；宿主不传就没有这一项（浏览器 config-web 里没有）。它只是一项导航，不另开一层、也不占用主区视图。
- 设置侧栏固定 260px（与桌面主侧栏的默认宽度一致，但不跟随主侧栏被拖宽后的宽度）：设置页没有独立拖拽条，跟随主侧栏会让拉宽后的主侧栏把设置导航撑掉半屏，而这里的菜单项都很短。导航行与主页面入口同一套尺寸：28px 高、13px 字、14px 图标、左右各 10px 内边距。
- 新页面只用既有积木：`PageFrame`、`Button`、`Tag`、`Switch`、`CollapsiblePanel`、`SettingsGroup`、`SettingRow`、`SplitView`、`ControlEndpointList`；文案走 `labels.ts`。
- 三块骨架：`PageFrame`（窄页头 + 内容区）、`SettingsGroup` + `SettingRow`（一页一块面，行间靠留白分开）、`SplitView`（左列表 + 右详情）。
- `SettingRow` 默认左名右值，字段名右对齐，必填星号用 `required`。标签列通常 150px，Config 120px，弹窗与窄栏 96px。`fields` 容器小于 320px 或 `wide`（如主题卡片）才上下排。标签与开关居中对齐 28px 控件首行。弹窗控件填满右列。纯文字 `hint` 折进字段名后的独立说明按钮，悬停、聚焦或点按可读；操作、阻断提示和错误留在控件下，不能放到说明里。
- Web 基础控件以 Arco Design React 为实现：`Ui.tsx` 保留共享语义接口，`SelectMenu` / `DateField` / `Modal` / `DataTable` 适配原有业务契约，普通输入从共享入口引入 `Input` / `InputNumber`，动作菜单复用 `MenuList` / `MenuItem` / `MenuSeparator`（嵌套使用 `MenuSubmenu`，共享表面、行样式及键盘导航）。`ArcoProvider` 供完整 App 统一配置语言、尺寸与弹层容器；`ArcoAction` 透传原生按钮事件与 ref。标准表单使用 Arco `small`（28px / 14px），密集工具栏使用 `mini`（24px / 12px）；不按设置页容器重写基础控件高度，20/22px 纯图标动作保留业务特例。设置骨架圆角采用 2 / 4 / 8 / 12px 阶梯。`arco-settings.css` 按需载入控件样式，在 `body.mica-arco-theme` 与 `.mica-config-ui` 映射主题；页面旧控件皮肤不得覆盖 Arco。保留页面骨架、导航、布局与专用编辑器，不另写第二套基础控件。
- 浮层只有一套皮肤：`.mica-menu` 与 `.mica-picker-surface` 写在同一条声明里（白底 `--mica-arco-bg`、1px `--mica-arco-line` 描边、6px 圆角、`--popup-shadow` 亮暗两档的淡投影），模型面板（`.composer-model-panel`）也取这一份，不要在调用处另写边框 / 圆角 / 阴影。`FloatingMenu` 与 `conversationMenuSurface`（右键菜单、二级菜单、输入框「+」的级联子菜单）同样套 `mica-picker-surface`，根菜单与子菜单必须同底色，不再保留 `bg-panel/98` + `backdrop-blur` + `shadow-2xl` 那套旧皮肤。行是 28px 高、13px 字、14px 图标（图标位 16px）、4px 圆角；悬浮与聚焦用 `--mica-arco-raised`，`--mica-arco-active` 只留给选中态，悬浮不换字色（Arco 的 `.arco-btn-text:hover` 会把文字染成主色，已被压掉）。改行高要同步 `browser-recents.js` 的 `RECENT_ROW_HEIGHT`（它按行高算「最近访问」浮层窗口的高度），否则浮层会多出一条空白。
- 纯图标动作显式传 `iconOnly`，共享适配层用双轴居中，禁止沿用文字内边距；文字动作继承所在工具栏字号与字色，状态色仍交给 Arco。普通导航、工具栏与文字动作使用当前主题的中性色，不套 Arco 默认蓝色；主操作与选中态才使用主题强调色，危险/成功/警告保留语义色。主题沿用现有六套与 `auto`，组件及 body Portal 通过同一份 token 映射即时更新。
- 按钮统一两种形态，所有标准按钮都有边框与背景色：**主按钮**（共享 `Button variant="accent"` / Arco `type="primary"`）是主题强调色实心底（浅色主题即蓝底白字）+ 同色系描边；**次按钮**（`default` / `ghost` / `danger` / `danger-ghost` / Arco `secondary`）是淡色底（`--mica-arco-raised`）+ 1px 边框（`--mica-arco-line`），悬浮加深描边（`--mica-arco-line-strong`），危险动作用淡红底 + 红字 + 淡红边框。`ghost` / `danger-ghost` 不再渲染无框纯文字；整行按钮（`mica-arco-row`）、菜单行（`mica-menu-item`）与 `ArcoAction` 的纯图标工具动作不吃这层边框，不要给它们补外框。映射在 `Ui.tsx` 的 `Button`，描边规则在 `mica-config-ui/web/arco-settings.css` 的 `@layer mica-arco`。
- 折叠按容器宽度（`@container page (max-width: 860px)`），不按视口。
- Config 页只按字段编辑 providers；`mcpServers` 与 `capabilityDefaults` 不在这页编辑——前者在 MCP 页按字段填，后者跳到 Capabilities 页。
- MCP 页没有左列表：`mcpServers` 的协议与字段是固定的，一页就一个 `SettingsGroup`，一个 server 一张可折叠的 `entry-row`（与服务商同一套行），折叠行显示名称 / 连接方式 / 命令或地址 / 连接状态，展开接字段行。类型用 `Segmented`，本地进程填命令 / 参数 / 环境变量 / 工作目录 / 标准错误，HTTP 填地址 / 请求头；切类型会删掉另一侧的已知键（配置文档里同时留着 `command` 与 `url` 的条目说不清是哪种）。连接状态与工具列表只属于当前 `settings://config`，类型换掉后不再显示。右上角「编辑 JSON」是**整份** `mcpServers`（也接受文档里抄来的 `{ "mcpServers": { … } }`），与表单是同一份内容的两种形态；转换唯一实现是 `web/mcpDraft.ts`。
- MCP 的读写都走整份：`readMcpDetails` 返回文档里的 `mcpServers` 原文（`content`，不展开 `${VAR}`——按展开后的值写回去会把占位符换成这一台机器的端口），保存是 `writeMcpServers(content)` 一次写整份。逐条写会把改名 / 删除拆成两次请求。
- Config 有服务商时先展示新会话默认模型，空配置先展示添加入口。默认模型、服务商编辑和添加弹窗均左名右值；自动选择显示第一个可用服务商和模型。服务商折叠显示 id / 协议 / 隐藏状态 / 模型数，地址见悬停提示。请求头在高级设置里，删除在展开区且需要危险确认；有错误强制展开并标「待修正」。「添加服务商」是弹窗（`web/components/AddProviderDialog.tsx`，共享 `Modal`）：同一套字段先在弹窗里填好并做名称必填 / 不重名 / API Base 必填校验，确认后才追加进配置文档并展开那一行；取消不会在列表里留下空壳。模型列表全靠手填（没有「模型列表地址」），展开体的「测试连接」：它用页面上当前的地址 / Key / 协议 / 第一个模型发一次最小请求，结论就写在按钮右边。
- 配置页的公共客户端方法在 `mica-config-ui/web/actionClient.ts`。浏览器客户端和 Bun 服务端按 `apps/config-web/src/httpRoutes.ts` 中相同的方法、路径和视图收发请求。普通模式由 Bun 接受 `/api/events` 心跳，开发模式由 Vite 的 HTTP 监听器直接完成握手，普通 API 经代理到相同的动作处理器。
- Sessions 左栏两端都经 `packages/mica-config-ui/src/server/sessions.ts` 的数据协议读取：本地 SQLite 使用元数据投影与 revision 缓存，云端使用 Session Service 列表；详情、对话分页与 Context 共用 `sessionView.ts`。
- Roles 保持左列表 + 右编辑器：`default` 保留选择，明确标为「默认系统提示词」，正文只读且可复制；选择它不重复追加。自定义 Role 只编辑追加正文，页面说明它位于默认正文之后、同属系统提示词，不替换默认正文。两个宿主都拒绝创建、写入、删除 `default` 及其大小写 / `.md` 后缀 / 首尾空白别名。
- Roles 页与 Skills 页共用 `.role-layout` 左右两卡布局：左卡每行是选中按钮 + 右侧「默认 / 只读」标记或「设为默认」紧凑按钮（不再单独放默认 Role 设置组）；右卡沿用 `.editor-pane-header`（角色名 + 路径或默认提示词副标题，只读时右侧写「只读」，不放复制正文按钮）与编辑器。
- 会话提示词有 `snapshot.systemPrompt` 时以存档为准；没有记录时，对话与 Context 分析只以「当前默认正文 + Role 追加正文」作展示参考，不写回快照。系统提示词页仍明确显示「没有记录」，参考内容不冒充当时发出的完整提示词。
- Context 分析的工具定义只读 `snapshot.lastToolSchemas` 的最近一次请求记录，Tool Schema 总数计入占用来源并提供独立明细，MCP server / 工具是其子项，不重复计总量；旧会话显示「未记录」，compact 后说明这组数据与当前快照不完全对应，不拿当前工具集冒充历史。
- 浏览器侧（`web/`）只能 import 纯子模块：`mica-plugin` / `mica-common` 的包入口会顺带导出读写文件的模块，dev 下整页白屏且 tsc 与单测都看不出来（`web/browserImports.test.ts` 静态挡住）。
- 密钥类输入统一用 `web/components/SecretInput.tsx`：默认密文 + 眼睛按钮切明文，明文状态在组件内，收起或换页自动回到密文。
- 默认模型可填写可选的 Effort 档位；留空按模型默认值。
- 表单转换唯一实现 `web/configDraft.ts`；写入保留未知键，已知键固定顺序，可选字段留空即删键。MCP 页同理（`web/mcpDraft.ts`）。
- Capabilities 页只有一份「默认配置」，页签顺序是 提示词控制 / Tools / Skills / MCP servers，顶部不放作用范围切换也不放搜索：默认值读写仍在 `src/server/capabilityDefaults.ts`，静态目录合并插件清单、已发布技能与常驻宿主写下的 `plugin-tools.json` 工具投影（`subagent_*` 这类插件工具靠它列出，见 `plugins.md`；读侧按启停过滤）。有会话宿主时 `ConfigWebApp.capabilitiesRuntime` 接到该会话的 `mica/capabilities/get|set`，展示实际注册工具、技能归属与完整 schema，没有宿主时明确提示读不到动态正文。与会话设置共用的能力列表中，单项组直接平铺，多项组保留组头与整组开关。名称、描述与来源组成可键盘访问的详情入口，右置开关独立启停。「只看关闭项」在分组后过滤，不影响整组操作范围与计数。Tools / MCP 标默认启用，Skills 标默认注入。
- Capabilities 不单独提供 Plugins 页签；插件来源直接标在 Tools / Skills / 提示词控制的对应条目上。宿主 `builtin.*` 直接在 Tools / 提示词控制中展示；工具来源显示插件名称或「内置」。当前会话确认某插件没有提示词段落时，不画无效的「提示词注入」开关。
- 提示词控制是单列列表，一行就是提示词里的一段；段名取注册的可读 `label`，插件来源优先取运行时快照的 `pluginName`，宿主内置段只显示段名，不把 `builtin.*` 标识上屏（`web/components/PromptControlsPanel.tsx`）：行首把手拖动排序，行上一枚开关决定是否注入，展开后才出现编辑器与“原文 / 恢复原文”。不显示字符数、复制正文、整份预览这类辅助信息，也没有说明性提示行；空段落展开时压缩编辑器高度并注明「当前为空，不会注入」。把手支持 ↑/↓ 微调（键盘可达）。展开/收起是 160ms 的 `grid-template-rows` 过渡（收起先收高度再卸载编辑器，箭头同速旋转），`prefers-reduced-motion` 下全部关掉。全局控制存配置文档 `settings://prompt-controls`（含 `order`），不改插件文件或存档，下一轮开始生效；固定 system 行没有把手，始终留在首位、始终只读。
- 插件页是「目录 + 整页详情」：目录首个页签是「全部」，其后按已声明的桌面能力 / 可配置能力 / 其他工具 / 用户来源切换卡片网格（停用的卡片压暗），每张卡显示清单 `icon`（`web/pluginIcons.tsx` 的 `resolvePluginIcon`：`mascot-*` 整彩 SVG 资源（`web/icon-assets/`，`?raw` 内联成 `data:` 图片，卡片与详情分别用 34px 和 44px 的 `variant="catalog"` 彩稿，透明版描边按原宽度的 80% 显示，16px 及以下默认用 `compactIcons` 单色线稿，`variant="brand"` 保留彩稿）或 lucide 线性图标，未登记回落默认方块图标）与一枚启停开关（卡片是「外壳 + 打开详情的按钮 + 右上角的开关」，开关不能塞进按钮里）；点开进入单插件详情页，返回走详情页自己的返回行。**开关是唯一的启停控件**：卡片脚注与详情页信息表的「加载」行只说装配结论（已加载 / 已跳过 / 加载失败 / 尚未加载，停用时是「已停用」），不要再放一枚「已启用」标签去重复开关的语义（唯一实现在 `pluginRunningStatus()`）。清单 icon 不参与内核逻辑，只在配置页呈现。
- 详情页右侧信息表只有标识 / 加载 / 目录 / 日志四行、单行省略；「日志」是路径链接（单击选「在 Finder 中打开 / 在 Mica 中打开」，⌘ 点击直接进编辑器，用的是 `PathLink` + 宿主的 `revealPath` / `openPathInEditor`），目录那行不是——官方插件的目录是仓库里的相对路径。插件里的文件清单不进界面（`PluginInspection` 不读目录），用户要的是「装没装上」而不是文件浏览器。
- 插件设置在详情页按清单渲染：开关用共享 `Switch`，数字用 Arco `InputNumber` 的按钮模式，单位定宽；手输草稿不夹值，步进才按边界归一，校验与落盘规则不变。
- 插件声明 live `status` 时，详情页把第一行作为右上角状态标签并每秒刷新；单行状态不再重复画底部「运行状态」组。自动连接动作用 `onSave`，不再占设置页底部操作区。
- 所有页面不设保存按钮：`useAutoSave`（400ms 防抖、串行写盘、卸载补发）；校验不过不写盘。
- 新建/删除/放弃用 `DialogHost` 的 confirmDialog / promptDialog。
- 共享 Modal 的 inline / body Portal 都保留 Arco 的 focusLock 与 autoFocus，不叠加 DOM-only Tab 陷阱、不延迟强抢关闭按钮；最上层弹窗卸载后待焦点锁注销再恢复 opener，输入框 autofocus 不被覆盖。设置页与共享弹窗通过 `data-tab-default="allow"` 保留 Tab 遍历，输入法组字时不提交或关闭。
- `SettingsSearch` 按宿主可见入口搜索固定的中英文关键词。`settingsSearch.ts` 只索引设置入口，匹配结果定位到 `data-setting`、能力页签或页头。待异步表单挂载后聚焦并高亮，用户开始新操作即停止等待。外观页悬停预览配色，选择时才切换主题。
- 配置页产物由用户决定何时生成：明确要求构建时跑 `bun run build:config-web` 并更新 `generatedStaticAssets.ts`；日常源码改动不自动构建或重启。
- 样式限定 `.mica-config-ui`；桌面 app.css 与配置页共用 Darcula 暗色 token；页面级 html/body 高度链归宿主。

## 主题（6 套主题 + 跟随系统）

- 主题是默认能力：「跟随系统 / Darcula / 浅色 / Catppuccin Mocha / Catppuccin Latte / Tokyo Night / Tokyo Night Light」，设置在 Settings → Appearance（偏好存运行时界面状态 `theme`，默认 `auto`）。注册表只有一份：`packages/mica-web-shared/theme.ts` 的 `THEMES`（id / 明暗档 / 画布色 / 同源配对的另一档）；`apps/desktop/src/renderer/src/theme.js` 是渲染层唯一入口，切换只改 `<html data-theme>` 与 `data-appearance`，不重载页面。
- `<html data-theme='<id>'>` 选具体主题，`<html data-appearance='light|dark'>` 只表达亮/暗——所有「亮底要单独处理」的规则（阴影权重、查找条输入框、屏幕涂层）都挂在 `data-appearance` 上，新增主题自动继承，别按主题 id 再写一遍。
- 颜色只用 `--color-*` / `.mica-config-ui` 容器变量：默认暗色（Darcula）的取值在 `@theme` 与 `.mica-config-ui` 默认块里，其余每个主题一个 `html[data-theme='<id>']` 块。**加主题 = 注册表加一项 + 各宿主补一个块**：桌面 `assets/app.css`、设置页 `packages/mica-config-ui/web/styles.css`（含主题卡预览色板）、终端窗口 `renderer/src/terminal-page.css`、xterm 表 `renderer/src/terminal-theme.js`、monaco 主题（`monaco-runtime.js` 用 `--color-*` 的镜像值）。`theme-tokens.test.js` / `appearance-tokens.test.ts` / `theme-boot.test.js` 会逐个主题拦住漏掉的那处。
- 第三方主题的取值走**上游原始调色板**，不照着截图调：Catppuccin 取自官方 `palette.json`（`mocha` / `latte` 的 `colors` + `ansiColors`），Tokyo Night 取自 `enkia/tokyo-night-vscode-theme` 的 theme JSON。亮底主题的 ANSI 彩色若在上游画布上不够 4.5:1（Catppuccin Latte 的绿/黄/品红就是），按同一色相压暗后再落地，并在块里写一行注释说明——别直接抄上游导致终端输出糊在浅底上。
- 亮色的取值**逐档取自 DeepSeek 开源设计仓库**（`deepseek-ai/deepseek-harness` 的 `packages/client/ui-theme/src/styles/design-platform.css`：`--dsw-static-neutral-bluish-*` 调色板 + `--dsw-alias-*` 语义层；对话各层的用法看 `packages/client/ui-chat/src/client/chat/*.module.css`），保留其基础色板与产品表面，文字可读性和控件状态以 Mica 的语义适配为准，不要求逐值复刻；要核对来源就看同一份上游样式文件。改亮色前先看那份文件的语义：正文、菜单、标题都是 `label-primary`（neutral-bluish-1000 近黑，不是中灰；亮色顶端两档因此并成同一个值），过程文字（工具行/思考）使用可读的 `label-secondary`（neutral-bluish-700），辅助时间等信息退到 `label-tertiary`（neutral-bluish-600），用户消息带是 `--dsw-specific-bubble`（deepseek-50 淡蓝），行内代码是 `markdown-inline-code`（浅底 + `border-l1` 描边），面板是 `neutral-bluish-50`，选中行是 `neutral-bluish-100`（= `--color-active`，会话行/导航/文件树都用它，不要用洗色层凑），洗色层是带蓝调的 `rgba(38 49 72, α)`。
- Arco 的 `color-text-3`（提示/次要信息）与 `color-text-4`（禁用值）分别映射；浅色设置说明取可读灰，禁用值在适配层由前景与画布混合。品牌链接蓝保留，实心主按钮另由 `--mica-arco-accent-solid` 加深以保证白字可读；普通确认/输入对话框的确定动作使用共享 Button 的 `accent`，不是表示当前项的 `primary`。
- 因此亮色有五个专属 token 不能回退成通用灰阶：`--color-nav-fg`（侧栏/菜单行）、`--color-bubble`（用户消息带）、`--color-inline-code{,-bg,-border}`（行内代码药丸）、`--color-heat-empty`（热力图空格：亮色 canvas 是纯白，铺在 panel 卡片上等于没有网格）。`theme-tokens.test.js` 钉住了这些锚点，值要改就一起改测试并写明理由。
- 提问（`ask` 插件）有一支**自己的识别色** `--color-ask` + 压在它实心底上的字色 `--color-ask-contrast`：卡片问号图标、选项勾选标记、「提交」按钮、输入框聚焦边框，以及侧栏/快速打开里「等你做一个选择」的圆点全用它。**不要退回主题强调色**——强调色在浅色主题里就是蓝色，会和未读蓝点、主按钮混在一起，一笔等你点选的卡片就认不出来。六个主题各取自家调色板的青（Darcula ansiCyan / Catppuccin teal / Tokyo Night ansiCyan / DSH 深青），亮底主题要压深到白字 ≥4.5:1。侧栏与快速打开的等待点用 `bg-ask chat-dot-ask`，与其它状态点同尺寸（8px `size-2`），只做常驻透明度呼吸，**不加光晕、不做缩放**；不要退回未读那种闪一下就停的 `chat-dot-unread`——ask 是唯一卡住等你动手的状态，靠持续呼吸和识别色区分。`theme-tokens.test.js` 校验 token 存在、对比度、`--color-ask` 不等于 `--color-accent`，以及侧栏不再出现 `bg-accent chat-dot-unread` 组合、等待点走常驻呼吸且不放大。

## 动效

- 主桌面结构切换用 `--motion-panel`（280ms）。`.workspace-grid` 只收放网格首列，侧栏本身始终以用户设置的展开宽度右对齐；顶栏开关用同曲线平移。`body.is-resizing-sidebar` 关闭这两处过渡，拖动仍由 `--mica-sidebar-width` 驱动。手机抽屉和分享页不使用该网格。
- `CollapsePreview` 与 `Collapse` 共用网格折叠机制，预览按行高保留、正文不卸载，仅折起多出的部分。主对话与会话列表的渐隐只画在有更多内容的那一侧，不盖住吸顶栏、不拦截点击。状态图标在工具行尾固定占位，流式文本与计时刷新不重播入场。
### 交互时长与应用范围

桌面和独立 Config 共用 `packages/mica-config-ui/web/arco-settings.css` 声明的时长。颜色、选中值、焦点和可点击性随操作更新，动画只呈现变化过程。按键连发和连续点击随时可以改变目标。

| 行为 | 时长 | 适用范围 |
| --- | ---: | --- |
| 直接操作 | 0ms | 输入、按下、拖动、放置提示和用户主动关闭浮层 |
| `--motion-feedback` | 80ms | 悬停与按钮释放后恢复颜色 |
| `--motion-selection` | 120ms | 时间/页签指示线，设置内容区初次挂载的轻微淡入 |
| `--motion-popover` | 140ms | 快速选择器与侧栏卡片入场。定位壳和内层最多一处播放 |
| `--motion-collapse` | 160ms | 树分区、设置折叠与箭头。反向过渡可以更短 |
| `--motion-enter` | 180ms | Arco 弹窗与遮罩同步进入 |
| `--motion-exit` | 110ms | 适配保留退出态的 Arco 弹窗。直接卸载的弹窗立即释放焦点和遮罩 |

桌面布局时长保留在 `assets/app.css` 的 `:root`，`--motion-fast/base/slow/panel` 分别为 90/140/200/280ms。`@theme` 的 `--default-transition-duration`、`--default-transition-timing-function` 控制 Tailwind 的默认过渡。终端收起比展开快一档。

### 组件交互

- 桌面通用入场维护在 `app.css` 末尾的「动效」段。`@keyframes motion-pop-in`（浮层、右键菜单、选择器，4px + 0.98）、`motion-rise-in`（切页、卡片、提问卡与排队项，5px）、`motion-pane-in`（对话区里打开的文件，横向 12px）、`motion-swap-in`（内容替换，3px）、`motion-toast-in`（顶部通知）、`motion-fade-in`（设置页、图片遮罩与选择器遮罩）。新面板要入场就在那里加它的类名，别在组件文件里另写 keyframes。
- 入场默信用 `animation`：元素挂载即播，`display: none → flex` 切回可见时也会重播，所以 `App.jsx` 里那些常驻实例（对话 / 统计 / 文件靠 `visible` 切 display）不需要 JS 配合。**自绘面板里唯一的退场是终端抽屉**：外层高度在设定值与 0 之间过渡，用 `@starting-style` 补首次挂载的起始帧，结束时才把 `visibility` 切掉（`step-end`），内层保持固定高度让 xterm 不被反复 resize；其它面板仍然只做入场，不为退场引入延迟卸载（Arco 弹窗自带的开合动画不在此列）。
- 桌面 `Collapse.jsx` 与配置页 `.settings-fold` 共用 `useBodyAnimation(open)`，首屏已展开的内容不重播。之后展开用 `@starting-style` 从 `0fr` 进入 `1fr`，收起立即设置 `aria-hidden` 和 `inert`。只监听本层网格过渡的 `finished`，被中断时取消旧卸载回调；无过渡则立即卸载。显式 `duration` 只写入 `--collapse-duration`，JS 不复制时长。长列表传渲染函数，收起时不生成整批行。文件树继续按需挂载。
- 可旋转的箭头（`rotate-90` 切换）要带 `transition-transform`：Tailwind v4 把 `rotate-90` 编译成独立的 `rotate` 属性，而 `transition-transform` 的 `transition-property` 含 `rotate`，两者才配得上；只写 `rotate-90` 是瞬间翻转。
- 页签 / 筛选切换后的内容用 `.motion-swap-in`（淡入 + 抬 3px，140ms）：例如统计页切换会话筛选后的会话明细。它只在元素**新挂载**时播——同类型元素复用同一个 DOM 节点时不会重播，所以换内容的分支要真正换组件或加 `key`。
- 图表里的数据条用 `.motion-bar`（从 `scaleX(0)` 长到目标宽度，200ms；右对齐的底纹条用 `.motion-bar-right`）。目标宽度仍然由行内 `style` 给出，动画只负责「从没有到有」；不要改成过渡 `width`，一屏几十条会逐帧重排。
- 树行、选项、菜单项和页签按 `role` 共用 `--motion-feedback`。按下整行只改底色，不能让文字和点击区域缩放。选中指示线在 `SelectionRail` 中只对真实切换执行 `translateX` 和 `scaleX`，尺寸变化、计数更新与首次装配直接对齐。键盘导航只横向露出目标项，保持正文滚动位置。
- 常规反馈只改变 `opacity`、`transform` 和颜色。尺寸变化限于分栏、折叠和抽屉等结构操作。滚动和拖动中不逐帧写布局，直接操作的目标不带滞后过渡。
- 浮层的 `transform-origin` 跟着锚点：`.chat-popover` 是 bottom right，`.chat-completion-palette` 是 bottom left，`.quick-pick-panel` 是 top center。统一成 center 会让它们像从中间弹出来。
- 桌面独立操作按钮按下立即缩到 0.98，放开用反馈时长恢复。整行、选项、页签和禁用按钮排除。
- 统计页的概览卡片和明细分区入场（`.stats-panel` / `.stats-section`，按 `.stats-overview` / `.stats-modules` 的 `:nth-child` 28ms 步进）写在 `stats/stats.css`，keyframes 仍取 `app.css` 的 `motion-rise-in`。
- 弹窗动效在 `arco-settings.css` 覆盖 Arco 默认过冲，缩放从 0.985 到 1。Popover / Dropdown 交给 Arco 做碰撞和焦点处理，`duration: 0` 使内容出现就能点；视觉过渡不能推迟命中。侧栏带鼠标通路的卡片只动内容，测量稳定的定位壳。
- 配置页只在新挂载的 `.page-panel` 上用一次透明度变化。同一页面内的选择、搜索和插件详情不因动效更换 React key，不重置表单、焦点或自动保存状态。服务商、请求头与提示词收起时立即退出交互；密钥随服务商关闭重新遮挡。
- 减少动态效果同时处理 CSS 和挂载期。桌面通用过渡压缩到 1ms，输入卡、网格折叠、筛选浮层与按钮按压不做位移或缩放。Config 范围内取消装饰过渡，Arco Collapse 依赖 `transitionend` 恢复自然高度，保留 1ms。

### 交互验收

- 在 `4h → 12h → 全部` 和 Capabilities 页签之间快速切换，只保留一根下划线并停在最后一次选择上。入口获得焦点后允许继续输入或按方向键。
- 在 Recent 或服务商半展开时反向，不能跳回起始高度、等待计时器或丢失仍可见的编辑状态。打开减少动态效果再试一次。
- 按住一行时模拟另一条会话更新，标题和时间可变化，选中的位置应稳定到操作结束。过滤范围变化、外部定位与删除的最新数据优先。具体实现见 `desktop.md` 的会话列表部分。
- 参考 [Telegram Desktop 的指针操作期间冻结列表](https://github.com/telegramdesktop/tdesktop/blob/ee5819bf3913f9e61cb4135c07bb37f58798711e/Telegram/SourceFiles/dialogs/dialogs_inner_widget.cpp#L2317-L2326)、[选中范围的位置和宽度插值](https://github.com/telegramdesktop/tdesktop/blob/ee5819bf3913f9e61cb4135c07bb37f58798711e/Telegram/SourceFiles/ui/widgets/discrete_sliders.cpp#L230-L246)与 [lib_ui 的 SlideWrap](https://github.com/desktop-app/lib_ui/blob/821c45089c85e2d829d4882403c51538a01bd041/ui/wrap/slide_wrap.cpp#L55-L78)。Mica 自行确定时长，折叠和下划线由浏览器执行过渡。

## 界面审查清单（新增页面、面板、弹窗必查）

- 顶部临时提示走 `renderer/src/notify.js` + `NotificationHost.jsx`：`notify({ key, text, detail, level, timeout, actions })`，同 key 原地更新，最多三条，`sticky` 置顶；需要「页面刷完再提示」用 `queueAfterReload`。外观直接复用 Arco 的全局提示 `Message`（圆形状态图标、顶部居中堆叠与进出场动画都由组件库负责，`level` 映射 `info / success / warning / error`），`NotificationHost` 用 `Message.useMessage()` 渲染 holder 并只把队列同步过去（React 19 下静态 `Message.info()` 会调已移除的 `ReactDOM.render`；`duration: 0`，关闭由通知队列触发；`actions` 在正文右侧，套 `.mica-config-ui.is-embed`）；`app.css` 只补层级（高于弹窗）、限宽与正文排版，不要另写一套提示卡片或自定义卡片动画。不要另外写浮层。

- 控件只用 `@mica-config-ui/web` 那一套（`Button` / `Tag` / `Alert` / `Empty` / `Switch` / `Checkbox` / `SelectMenu` / `DateField` / `Segmented` / `Input` / `InputNumber`），原生 `<select>`、`type="date"`、`type="checkbox"` 一律不用——`web/noNativeControls.test.ts` 按源码挡住，插件页面同样在范围内。
- Arco 基础样式通过 `body.mica-arco-theme` 覆盖完整应用及 Portal；设置页布局样式仍限定在 `@scope (.mica-config-ui)`。不要把整个 App 包进 `.mica-config-ui`（它带整页尺寸与配色）；内嵌设置布局才套 `mica-config-ui is-embed`。
- 模型、提问历史、会话快开、目录、分支、输入补全及上下文摘要采用 `arco-settings.css` 的 `.mica-picker-surface` 和 `.mica-picker-row`。主文字优先保留宽度，元信息按列对齐。可选择行支持键盘高亮和触控尺寸，只读占用行用条宽表示同一分母下的比例。行内文字（路径、分支名、模型名、会话标题、提问标题、菜单项文字等）一律允许鼠标拖选复制：行样式放开 `user-select: text`，行 `onClick` 用共享的 `clickCameFromTextSelection`（`web/textSelection.ts`，底栏 `StatusBarAction` 与菜单行 `MenuItem` 同一套）挡下「拖选后松手」的那次点击，键盘触发不受影响；选择器行不得再用 `onMouseDown preventDefault` 挡框选，拖选中冻结高亮。焦点**不在松手时**强制归还搜索框（`input.focus()` 会清掉刚框出的选区），改为下一次键入时由 `refocusPickerInputOnKeyDown` 归还，复制等修饰键快捷键不拦。纯拖拽柄、刻度条、图标动作与带 HTML5 拖拽的行（文件树）例外。
- 快捷按钮预览、动态菜单、浏览器窗口列表和设置页路径菜单使用共享 `ArcoPopover`（默认悬停 80ms 打开、离开 160ms 关闭；按需样式不载入全局缩放动画，所以 `duration: 0` 避免 Trigger 额外锁住指针），对话里的文本悬停提示使用共享 `ArcoTooltip`。Arco 负责定位与浮层表面；Arco 浮层（设置页、预览、选择器）里的动作行复用 `MenuList` / `MenuItem`，对话与列表的右键动作菜单走 `ConversationMenu`（见下一条），两边都不要再另写菜单皮肤。其它 Portal 到 `body` 的专用浮层要声明自己的 `font-size` / `line-height` 并遵守减少动态效果偏好；纯文本保留换行，预览里的 Markdown 与纯文本使用同一字号行高。
- 右键动作菜单只有一套皮肤：`renderer/src/ConversationMenu.jsx`，主会话正文的右键菜单就是它，会话侧栏 / 会话列表必须复用同一组组件（`ConversationMenu` / `ConversationMenuRow` / `ConversationMenuSeparator`），插件项用 `leading` 放色点、勾选放在行尾。表面是纵向 flex、宽度由内容决定；`w-full` 的行只负责铺满，别在调用处补 width / min-width / padding——补了就会把菜单撑到跨区。表面取共享浮层皮肤 `mica-picker-surface`（与 `.mica-menu` / `FloatingMenu` 同底色、同描边、同投影）；二级菜单（如会话行的标记/标签）复用同一份 `conversationMenuSurface` 皮肤，挂到 `document.body`（以视口为参照，避免继承根菜单的层叠 / 滚动上下文、被根菜单偏移叠加），贴父行右侧展开、越界翻到左侧（`submenuPosition`）；行尾的纯图标动作（每行右侧的删除）用 `ConversationMenuRow iconOnly`，不另写行样式。带行尾删除的标记选项行是 `session-tree.css` 的 `.annotation-menu-row`：悬浮 / 键盘聚焦时整行（含删除按钮）一起高亮，选项按钮自身不再只亮到删除按钮左边；删除按钮 28px 点击区、15px 图标、默认 `--color-fg-muted`，悬浮给 `--color-overlay-strong` 底 + `--color-danger` 字色。编辑器的 VS Code 菜单、Maccy 和其它菜单不随之改样式。
- 子代理 / 等待任务详情显式使用 `ModalShell reading`，标题与说明分行，状态与正文只隔一条线。耗时分析弹窗（`TurnTimingDialog`）走默认外壳并且不排独立 meta 行：标题行只留「耗时分析」+「最近 N 轮 · 保留最近 50 轮」副标题，不重复解释句（三类含义在明细底部说明里）；`TurnTimingView` 的概览卡收紧留白、图例收成单行（色点 + 类别 + 占比 + 次数/耗时，不再每类套一块底色），弹窗高度随内容自适应、封顶 `min(70dvh, 560px)` 由 body 滚动。工具详情（`chat-tool-detail.jsx`）与后台 shell 任务（`BackgroundTaskModal`）走默认外壳：它们要显示命令与日志，浅色大边距的阅读版会让人和代码块一起糊在背景上；后台任务按「命令 / 输出」两段用 `ModalSection` + `CodeView`，标题、子标题与 meta 的排布与工具详情一致（任务 id 退到 meta 里）。其余宿主（特别是编辑器的输入和确认弹窗）同样走默认外壳、遮罩与字号。
- 快捷操作预览的正文使用对话阅读字体，代码与路径副标题使用等宽字体。预览标题与副标题排成一行，长文本自然换行，字号分别取 12.5/600 与 `calc(var(--chat-text-size) - 2px)`。主操作使用 `--color-accent-subtle` 与强调色文字，其余动作使用文字按钮。
- `app.css` 认识的状态色是 `--color-success` / `--color-warn` / `--color-danger` / `--color-accent`（明暗各一套）；`--green` / `--amber` / `--red` / `--blue` 只在组件库 `web/styles.css` 的 `.mica-config-ui` 作用域内定义，在 `app.css` 里引用它们等于没写，`color` 会静默落回继承——写状态色时先确认变量属于哪份表。
- 选中态不要用 `border-left` 或 `inset ... 0 0` 造竖直亮条，用背景、圆角边框与字重区分。
- 一行里的控件必须等高：原生 select / checkbox 要么 `appearance: none` 自绘，要么用共享组件。
- 一圈框只由一个元素画：已经自带外框的容器（查找条、插件浮窗的搜索行、设置页卡片里的控件行）里面的 `Input` 必须把 Arco 的描边与聚焦描边一起关掉，焦点态交给外层容器（`:focus-within`）。设置页那套通用输入框皮肤（`arco-settings.css` 里 `:is(.arco-input:not(...)):focus`）在桌面端也生效，权重比「三个类名」高一档，局部覆盖要额外加一档（例如 `#root`）才压得住，否则聚焦时会多出「框里套框」，输入的文字也会被那圈内框挤得和同一行的图标 / 按钮对不齐。
- 禁用态只掉颜色，尺寸、边框与位置不变。设置页的禁用输入框和下拉框保留 1px 常规描边，用面板底色与禁用字色区分，不随悬停加深。
- 共享 `Button` 只在 `icon` / `loading` 存在时才输出图标格。
- 图标与文字横排规则覆盖作用域内所有 `.arco-btn`（配置页也直接使用 Arco Button），不能只覆盖 `.ui-button`；桌面 Tailwind 会把 SVG 设为块元素，按钮必须使用单行 flex 布局。
- 整行按钮（图标 + 文字、`w-full` + `text-left`）要带 `mica-arco-row`：Arco 的 `.arco-btn` 居中与 `svg + span` 6px 左边距写在 layer 外，Tailwind 的 `justify-*` 压不住它，只有这条更高特异性的规则能把内容按回左边、把图标与文字间距交回 `gap`。**浮层/菜单里的整行按钮同样要带**——它一旦继承动作条那层淡字色（`.chat-composer-actions` 的 22%），整列菜单看起来就像全被禁用了；容器显式给回 `var(--color-fg)`。
- 同一动作区的主次按钮统一高度；文字主按钮 `flex: none` + 不换行。
- 字段名与控件按 `SettingRow` 对齐；复合控件只画一条外框。
- 条目列表不要靠 `padding-left` 造缩进，符号用 `li::before` 画在符号列里。
- 同一列的单位给固定宽度，避免每行步进按钮错位。
- 设置页的能力分类、插件分类和会话详情共用 `SessionTabs`，由 `ArcoAction` 提供按钮；左右方向键、Home / End 可切换，`SessionTabs` 与会话时间栏、搜索范围共用 `SelectionRail` 下划线。父级定位，依靠直接子项的 `aria-selected` 或 `aria-pressed` 与局部偏移确定位置，仅移动 `transform`，遵循减少动态效果偏好。
- 开关用共享 `Switch`；枚举值经 `labels.ts` 映射成中文再上屏。
- 长文本单行省略并带 `title`（`min-width: 0` + `text-overflow: ellipsis`）。
- 多行截断不要用 `-webkit-line-clamp` 配 `white-space: pre-wrap`：第二行正好落在硬换行上时 Chromium 会把省略号画到第三行并溢出自己的钳位盒（排队气泡的待发送正文就因此露出半行字、贴着下边框）。改用 `max-height: calc(行数 × 行高 + 上下内边距与描边)` + `overflow: hidden`，让行盒边界与钳位边界对齐；全文仍留在 `title` 里。
- 说明文字只留一处；状态放到操作行或状态列。
- 页头路径由 `PageFrame` 收拢成「…/末三级目录/文件名」，完整路径留在 `title`。
- 行内动作按钮用 `variant="ghost"`，破坏性的用 `variant="danger-ghost"`（红字、淡红底与边框）；两者与次按钮同一形态，只是语义与色调不同；列表行按钮写 `width: 100%`。
- 不要把字段逐个包成卡片；设置项用 `SettingsGroup` + `SettingRow`，列表/详情用 `SplitView`。
- 分组内的折叠条目（服务商、MCP）展开后沿用分组底色，标题和表单之间只留白，不再套底色或画内框。仅相邻条目间用细分隔线，底部操作不贴边。

- 业务表格统一用共享 `DataTable`（Arco `Table` 的 `mini` 档，原生边框、排序、分页和悬停），仅把业务排序交给调用方。Markdown 表格保留原文结构，文件选择保留原生 file 输入；`web/noNativeControls.test.ts` 检查普通输入、表格和错误提示是否绕过共享组件。

## 移动端

- <768px 单栏 + 会话抽屉，Files 树/编辑器切换。`?layout=mobile|desktop` 可预览。手机首次打开抽屉才挂载会话树，关闭时保留滚动位置、暂停正文搜索和列表属性更新。`SessionBlocks` 对 Recent 和时间筛选长列表按可见范围分组渲染，保留定位、拖动和编辑中的行。单行与分桶标题（含外边距）均高 1.5rem，行间距为 1px，调整行高时同步更新占位计算。
- safe-area 处理；表单字号至少 16px（Monaco 除外）。
- 输入框上方按钮的选择弹层（`QuickPickDialog`：运行电脑 / 项目目录 / Git 分支 / 补全）在移动端收成底部面板：不用锚点定位，portal 到 body，按 `--vvh` / `--vvh-top` 贴在键盘上沿，按 `data-mobile` 放大输入框与触控行高到 44px、标题栏带关闭按钮，桌面端的 `quick-pick-anchor` 仍只服务鼠标/桌面布局。
- 根高度取 visual viewport / innerHeight / clientHeight 中明显更小的信号，保持 `--vvh-top` 补偿。
- `sheet-drag.js` 只从手机模型或快捷选择面板标题起手，向下拖过 64px 松开关闭，列表滚动、输入框和按钮不接管。
- `TerminalKeyBar` 经 `term.input()`；xterm 使用 DOM 渲染器，字号/颜色走 options。
- xterm 软键盘补发仅覆盖空格与 A–Z，须 preventDefault；上游 #5614 仍处于 closed（未合并）状态，`@xterm/xterm` 6.0.0 仍会丢这些 input，删除前必须在真机复验。
