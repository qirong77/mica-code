# Mica UI 设计 Brief

> 当前桌面会话评审稿为 [11 Quiet Console · 会话精修](https://www.figma.com/design/dW9LhH78QZQZYTdmUUIBz4/Mica-Code-UI?node-id=1024-2)。尺寸、配色、状态与窄窗规则见 [主会话设计标准](mica-session-standard.md)。本文其余部分保留首轮审计和状态清单。
> 跟踪 Thread：`mica-ui`（Mica UI 设计重做跟踪）

## 1. 审计结论

Mica 不是一个需要换皮的通用 Agent IDE。现有 UI 已经形成稳定的产品语言，后续工作应以**保留 + 标准化 + 补齐状态**为主，而不是另起一套视觉。

### 真实视觉基线

- **桌面会话壳层**：左侧导航约 296px；主会话区白底；底部 composer 与 terminal dock；最底部 status bar。
- **配置/插件壳层**：顶部产品导航（对话与组件 / 设置 / 插件 / MCP）；左侧设置导航；右侧内容区；浅色主题下以白底、浅灰卡片、蓝色描边/选中态为主。
- **色彩**：当前代码有统一 token 系统和多主题支持。亮色主基线是白色 canvas、`#f9fafb` 级 chrome、`#4176e6` 级蓝色 accent、细灰色 divider；暗色有 Darcula / Catppuccin / Tokyo Night 等独立主题，不应在单页中混用。
- **字体**：界面使用 Inter / system sans；代码、路径、终端、inline code 使用等宽字体。
- **尺寸**：桌面 renderer 的 UI radius 约 6px；配置 UI 遵循 Arco 的 2 / 4 / 8px radius ladder；配置单行控件高度约 28px；正文 14px、辅助文字 12px、页面标题 18px。
- **交互风格**：细边框、轻背景分层、蓝色仅用于选中/链接/主要操作；状态色只表达状态；不使用大面积渐变、浮夸阴影或大圆角 SaaS 卡片。
- **语言**：当前核心界面以中文为主，真实文案比英文占位更能暴露布局问题，正式稿优先使用当前项目文案。

## 2. 必须保留的成熟特征

- 左侧会话导航及分组：Pinned / Projects / Recent
- 会话主区的消息阅读节奏、用户消息带、agent 输出、inline code、工具结果/终端输出
- composer 与 terminal dock 的底部工作区结构
- 顶部内容标题与右侧快捷操作
- 配置中心的顶部产品导航、设置侧栏、页面标题/副标题、卡片分区
- Arco 控件的尺寸、细边框、蓝色 outline / selected 语义
- 现有多主题 token 体系，不把亮色页面中的颜色硬编码成单一主题

## 3. 可标准化的地方

- 统一 `PageFrame / SettingsSideNav / SectionCard / FieldRow / StatusRow` 的命名和间距规则。
- 把 `selected / hover / focus-visible / disabled / loading / error / success` 变成组件状态矩阵，而不是各页面单独处理。
- 明确配置来源、同步 revision、MCP 连接状态和敏感值 mask 的信息层级，但不改变当前页面主路径。
- 统一会话列表行、工具调用行、终端 tab、状态栏的高度和文字截断规则。
- 使用 Auto Layout / 组件实例 / Variables 或 Styles；禁止继续用页面级坐标和裸 hex 堆图层。

## 4. 第一张正式稿建议

已先从 **当前会话主界面（Session / chat + terminal dock）** 开始，因为它是 Mica 最核心、最能代表现有成熟 UI 的页面，也是后续设置/插件页面的视觉基准。

### 目标

保留现有 1440×900 的桌面结构和信息密度，做一次**无破坏的标准化复刻**：

- 左侧导航与当前会话选中态
- 主会话标题和消息正文
- agent 输出中的列表、inline code、测试结果
- composer
- terminal dock 展开状态
- branch / path status bar

首稿不新增右侧上下文栏、不新增顶部产品壳层、不改变会话主交互路径。

## 5. 首张稿状态清单

### 需要设计

1. **Populated / idle**：已有会话内容，agent 已完成，composer 可输入。
2. **Streaming / running**：agent 正在输出，工具/终端执行中；保持布局稳定。
3. **Tool success**：命令成功，显示摘要与可展开的终端结果。
4. **Tool failure**：命令失败，错误状态明确，提供重试/查看详情路径。
5. **New session / empty**：没有历史消息，保留当前 Mica 的入口与 composer 语义。
6. **History loading**：会话历史加载中，不能产生布局跳动。
7. **Disconnected / sync error**：云端或连接断开，显示问题范围和下一步动作。
8. **Long content / overflow**：长会话标题、长路径、长命令、长工具输出的截断和展开。
9. **Terminal collapsed / expanded**：终端 dock 收起和展开，主会话区域宽高不跳变。
10. **Composer focused / disabled**：输入获得焦点、发送中、不可发送、附件/快捷操作入口。

### 本轮暂不设计

- 多人同时编辑同一会话：当前产品主路径不是多人协作画布；如后续有云端并发冲突场景，再单独定义。
- 移动端全套响应式：先完成桌面主窗口，再根据现有 `app-mobile.png` 补移动适配。
- 新增产品模块：不在首稿中引入新的右侧上下文栏或新的工作台信息架构。

## 6. 首轮 Figma 交付

- `07 Session · Populated · Current Mica`：1440×900 主状态，保留当前 Mica 的左侧导航、会话标题/消息流、composer、展开终端 dock 和分支/path 状态栏。
- `08 Session · State matrix`：10 个状态的状态板，主布局不变，只记录每个状态需要改变的内容、反馈和出口动作。
- 主状态已导出 PNG 并人工对照 `images/app-chat.png`：整体结构、分区、主次层级、浅色主题和终端占比保持一致；没有新增右侧上下文工作台或暗色 Agent IDE 视觉。
- 这轮使用的是 Figma 原生 Frame / Text / Rectangle 图层，仍需下一轮把真实项目图标、组件实例和 Variables/Styles 进一步接入，不能把这张稿视为最终组件库交付。

## 7. 设计 QA 门槛

每完成一张正式稿，必须：

1. 使用真实 Mica 文案和现有布局尺寸。
2. 使用现有 token / 组件规律，而非手工猜色。
3. Figma 导出 PNG，与项目现有截图并排对比。
4. 检查首要视觉焦点、信息密度、对齐、文字换行、截断、状态色和空白区域。
5. 记录差异和修正项，再扩展到下一张页面。
