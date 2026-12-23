# Mica UI 设计交接文档

> **历史记录 · 2026-12-21。** 本文保留设计决策及当时的工具链；本机路径、配置和验证结果不是当前运行手册。维护规则见 [UI 手册](../agent/ui.md)。
>
> 桌面会话以 [11 Quiet Console · 会话精修](https://www.figma.com/design/dW9LhH78QZQZYTdmUUIBz4/Mica-Code-UI?node-id=1024-2) 和 [主会话设计标准](mica-session-standard.md) 为最新评审依据。10 号稿保留供对照。
>
> 本轮更新了 Figma 主会话稿和设计文档，Mica 产品代码保持不变。

## 1. 已确认的设计范围

用户已选择第一版做完整桌面端体系：

- Foundations：颜色、字体、间距、圆角、阴影、图标、动效原则
- Components：按钮、输入框、菜单、标签、卡片、树、列表、面板、对话框、状态反馈
- App Shell：窗口结构、全局导航、侧栏、顶部栏、状态栏
- 会话工作区：会话导航、聊天区、上下文、任务/进度、消息状态
- 编辑器与终端：文件树、编辑器、diff、终端、面板切换
- 设置中心：Config、MCP、Skills、Roles、Network、Appearance
- 关键状态：空态、加载、错误、断线、权限、冲突、危险操作确认

## 2. Figma 前置准备结果

- Figma 文件：Mica Code UI
- 链接：https://www.figma.com/design/dW9LhH78QZQZYTdmUUIBz4/Mica-Code-UI
- File Key：`dW9LhH78QZQZYTdmUUIBz4`
- 当前文件没有遗留测试图层

### 写入工具链

Talk to Figma MCP 已配置到 Mica 云端配置：

- MCP 名称：`talk-to-figma`
- 本机命令：`/Users/qironglin/.bun/bin/bun`
- 本机入口：`/Users/qironglin/.mica/integrations/cursor-talk-to-figma-mcp/dist/server.js`
- WebSocket relay：`localhost:3055`
- 自动启动：`~/Library/LaunchAgents/com.qirong.mica-talk-to-figma-relay.plist`
- Figma 插件：Talk To Figma MCP Plugin

已验证 MCP 暴露 40 个工具，包含：

- `create_frame`
- `create_text`
- `create_rectangle`
- `set_fill_color`
- `set_layout_mode`
- `get_node_info`
- `delete_node`

已做过一次最小可逆验证：加入 channel、读取文档、创建 Frame、创建文字、读取节点、删除测试节点，结果通过。

注意：Talk to Figma 插件的 channel 是运行时生成的，不要把当前 channel 名写死到文档或配置中。

### 当前使用前动作

云端配置已经写入；如果从另一个 Mica 进程继续操作，需要先 reload/restart 一次 MCP 配置并再次检查 `talk-to-figma` 服务状态。当前设计会话已经通过插件连接并完成真实写入验证。

原有 Framelink Figma MCP 仍保留，用于只读读取设计稿和下载图片；Talk to Figma 用于写入画布。

## 3. 建议的 Figma 页面结构

1. `00 Cover & Principles`
2. `01 Foundations`
3. `02 Components`
4. `03 App Shell`
5. `04 Workspace`
6. `05 Editor & Terminal`
7. `06 Settings & MCP`
8. `07 States & Prototypes`

### 当前已落图

原先的四张探索板保留在 Figma 中，并已标记为 `ARCHIVE / EXPLORATION`，不作为实现基准：

- `00 Foundations · Mica UI`
- `01 Components · Mica UI`
- `02 Workspace · Mica UI`
- `03 Settings & MCP · Mica UI`

以下为前期迭代记录。

- `04 Standardized · Session`：基于当前 Mica 会话截图重做，保留顶部产品导航、左侧会话列表、中文信息层级、主色按钮、会话内容和终端状态；增加明确的上下文区。
- `05 Standardized · Settings`：沿用当前 Config 页面的大卡片、左侧设置导航、服务商/默认模型表单和自动保存语义；统一来源提示和字段层级。
- `06 Standardized · MCP`：沿用当前设置中心的框架，补充 MCP server 连接状态、工具数量、relay 信息和 masked environment variables。
- `07 Session · Populated · Current Mica`：第一张基于真实 `app-chat.png` 的高保真会话主状态稿，保留主布局、composer、终端 dock 和状态栏。
- `08 Session · State matrix`：会话主界面的 10 个状态板，不改变主布局，只定义每个状态的反馈和出口动作。

- `09 Mica · Refined Workspace` 和 `10 Quiet Console · Direction A` 保留用于比较会话区的信息密度和区域布局。
- `11 Quiet Console · 会话精修` 沿用桌面会话布局，完善选中与未读状态、消息脚注、模型和上下文用量、终端及底栏。稿中共 109 个可编辑文本图层，字体与图标的交付差异见主会话设计标准。

## 4. 已采用的设计方向

- Agent-first：让“正在做什么、影响什么范围、下一步能做什么”始终可见
- Context continuity：会话、代码、文件、终端和工具状态在同一工作上下文中连续切换
- Progressive disclosure：默认保持克制，复杂信息按需展开
- Reversible by default：危险操作、批量改动和 agent 动作提供预览、撤销和明确确认
- Source visibility：明确展示配置来源、MCP 连接状态、当前工作区和作用域
- Dense but calm：面向开发者保持信息密度，同时用层级、留白和状态色控制噪声

## 5. 已执行的设计顺序

1. 通过项目截图和源码审计当前桌面端与设置页
2. 识别现有视觉基准：白底、浅灰分区、Arco 控件、蓝色主色、中文信息密度
3. 将第一版通用探索稿保留并标记为 Archive
4. 基于真实 Mica UI 重新建立 Session、Settings、MCP 三张正式参考稿
5. 以 `images/app-chat.png` 为 1440×900 基准，重做 `07 Session · Populated · Current Mica`
6. 用 `08 Session · State matrix` 覆盖首张会话稿的 10 个主要状态
7. 通过 Figma 导出 PNG 和 MCP 读取节点，核验层级、文案和布局结构

## 6. 当前设计决策

- **不推翻现有 Mica 气质**：不采用另一套暗色 IDE / 通用 agent IDE 视觉；沿用当前白底、浅灰分区、Arco 风格控件、蓝色主色和高信息密度。
- **标准化而非重皮肤**：保留成熟的导航和页面结构，只统一选中态、表单字段、状态文本、来源提示、MCP 连接卡片与上下文信息。
- **中文优先**：正式稿使用当前项目真实中文文案和信息层级，避免用泛化英文占位文案掩盖布局问题。
- 保留现有主栏与底部终端。工具摘要放在回复上方，模型与用量放在输入区，分支与路径放在底栏。
- **配置来源可见**：Settings / MCP 页显式展示云端配置、revision 和同步状态，避免再次出现改了错误配置落点的问题。

## 7. 评审范围与后续迭代

本轮仅精修桌面端主会话并整理规范。Figma 已导出 1 倍和 2 倍图。窄窗样例用于评估空间分配，拖动、悬停和键盘操作需在产品实现阶段验证。

后续扩展页面、调整组件库、制作交互原型或修改产品实现前，先与用户确认范围。保留现有评审稿供对照。
