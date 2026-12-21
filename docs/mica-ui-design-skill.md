# Mica UI Design Skill

> 用于 Mica 的桌面端 UI 设计、重设计和 Figma 评审。目标不是复刻截图，而是保留 Mica 的工作台气质，做出可用、克制、好看的界面。

## 1. 产品判断

Mica 是一个本地优先的 AI 开发工作台，不是聊天 SaaS，也不是营销型 dashboard。它的视觉语言应接近：

- 原生桌面开发工具
- 紧凑、平面、可扫描的工作区
- 对话、工具输出和终端共享同一张工作表面
- 复杂度按需展开，不用卡片和装饰去包裹所有内容

## 2. 不可违背的视觉原则

1. **工作表面优先**：会话正文和终端是连续的工作区，不要堆叠同样的圆角卡片。
2. **信息密度真实**：首屏应接近真实 Mica 的密度；不要用大标题和大留白模拟“高级感”。
3. **只保留一个视觉焦点**：通常是当前用户输入或正在运行的 agent 状态，其他区域安静。
4. **颜色承担语义**：蓝色表示焦点/操作，绿色表示成功，红色表示错误，紫色只用于 agent/plugin 语义；不要把颜色当装饰。
5. **图标必须真实**：优先使用项目已有图标或 Lucide/系统图标；禁止用 Unicode 字符伪造一整套图标。
6. **文字是功能内容**：使用真实中文文案和真实路径；不添加无功能的 eyebrow、营销副标题、编号和装饰性 meta。
7. **层级用间距和字重建立**：边框、阴影、圆角只在确实需要区隔交互对象时使用。
8. **先设计关系，再设计装饰**：先确定区域比例、对齐线、内容流和状态，再决定颜色和表面。

## 3. Mica 参考基线

### 结构

- 1440 × 900 参考画布
- 左侧导航约 300px
- 主区顶部标题栏约 36–48px
- 用户请求是窄的高亮行，不是大卡片
- agent 回复使用自然流式文本和工具摘要
- composer 是主交互焦点
- terminal 是底部连续 dock，可展开/收起

### 颜色

以源码和真实截图为准；在 Figma 中先建变量，不要散落硬编码：

- Canvas: `#FFFFFF`
- Chrome: `#F7F8FA`
- Divider: `#E5E7EB`
- Text: `#1F2329`
- Muted: `#7A8294`
- Accent: `#4176E6`
- Prompt surface: `#EDF3FE`
- Success: `#16823D`
- Agent: `#7657C8`
- Terminal text: system green/blue syntax colors

### 字体

- 界面文字：优先系统字体栈（macOS：SF Pro / PingFang SC），不要强行引入品牌字体。
- 代码和终端：SF Mono / JetBrains Mono 等宽字体。
- 中文正文通常 13–15px；辅助信息 11–12px；标题只比正文高一级。

## 4. Figma 制作要求

- 先建立 Variables：颜色、间距、圆角、文字色。
- 组件必须用 Auto Layout；页面变化不能依赖手工移动几十个文本节点。
- 至少建立可复用组件：NavigationRow、PromptRow、ToolSummary、Composer、TerminalDock。
- 组件状态用 variants 表达：default / hover / selected / running / error / disabled。
- 每个页面先有一张真实内容稿，再补状态，不要先做装饰性 Foundations 板。
- 先做一张 1440×900 高保真页面；通过视觉评审后再扩展。
- 不用 Unicode 作为主要图标；不能用同一圆角和同一边框包住所有内容。

## 5. 两阶段工作流

### Phase A：方向和结构

1. 看真实运行截图和源码。
2. 写一句视觉命题，例如：`quiet console / calm density / one strong focus`。
3. 用 ASCII 或低保真块确认区域关系。
4. 只做一张方向稿，检查首屏是否有清晰焦点、是否过空、是否像一个真实工作台。

### Phase B：高保真和验证

1. 建 variables、styles、components。
2. 组合真实页面和真实文案。
3. 导出 PNG，和真实 Mica 截图并排比较。
4. 检查：第一眼、比例、密度、字体、图标、换行、状态语义。
5. 删除一个不必要的装饰元素，再交付。

## 6. 明确禁止的默认套路

- 大面积营销式空白
- 所有内容都做成圆角卡片
- `mica / LOCAL AI WORKSPACE` 之类未经产品需要的品牌装饰
- ALL CAPS 小标签、无意义编号、密集 meta 字符串
- 用 Unicode 字符模拟图标系统
- 只检查节点创建成功，不检查导出图
- 一次铺开整套页面而不先通过一张核心页面

## 7. 交付门槛

只有同时满足下面条件才算可评审稿：

- 看起来像完成的产品界面，而不是节点拼贴
- 真实内容换行自然
- 没有明显的“AI 生成式 SaaS 卡片”套路
- 核心区域的比例和信息密度合理
- 组件和页面结构可继续扩展
- 已导出并做过至少一轮截图视觉检查

## 参考资料

- Anthropic Agent Skills / frontend-design：<https://github.com/anthropics/skills/tree/main/skills/frontend-design>
- Figma Auto Layout：<https://help.figma.com/hc/en-us/articles/360040451373-Guide-to-auto-layout-in-Figma>
- Figma Variables：<https://help.figma.com/hc/en-us/articles/14506821864087-Overview-of-variables-collections-and-modes>
- Figma Components：<https://help.figma.com/hc/en-us/articles/360038662654-Guide-to-components-in-Figma>
- Figma Variants：<https://help.figma.com/hc/en-us/articles/360056440594-Create-and-use-variants>
