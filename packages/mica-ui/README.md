# mica-ui

`mica-ui` 是 Mica Code 的 Ink 终端 UI 包，提供应用根组件、对话视图、输入框、底部面板、基础组件和 UI 状态 store。

## 主要能力

- 应用与核心视图组件：`App`、`Conversation`、`TerminalInputUI`。
- 启动欢迎页：`Welcome` / `WelcomeUI`，空会话时显示单色块字符云朵图标与产品标语；终端太窄或太矮时自动收起图标，只留三行文字。
- 运行状态与日志组件：`WorkingStatus`、`AgentTurnLog`。
- 底部交互面板：`BottomSurface`、`DropDownUI`。
- 基础组件：`Dialog`、`KeyHints`、`SelectList`、`Spin`。
- 状态入口：`conversation`、`terminalInput`、`dropdown`、`bottom`、`panels`。
- 会话消息支持 `displayContent`，可在不改变实际上下文内容的情况下展示更易读的输入摘要。
- `notice` 和命令进度面板优先用可选的纯文本 `title` 作标题，`command` 仍用于识别同一条进度记录。
- 文本和图片输入处理：异步 `parseImageRefs` 会校验图片格式，并以原始字节生成多模态 content block。
- 输入文件引用：输入 `@` 后展示由插件 provider 提供的文件列表，支持继续筛选、方向键选择和 Enter/Tab 插入。
- 工具日志图标直接读工具 registry（`micaTools.getIcon()`）：内置工具在自己类里声明 `icon`，插件注册时给 `{ icon }`，本包不留静态表。

## 使用入口

```ts
import { micaUi } from '../packages/mica-ui/index.js';

micaUi.panels.status.connecting();
```

## 设计约束

- 本包只负责终端 UI 组件和 UI 状态，不直接调用 provider。
- 文件候选通过 `terminalInput.registerFileMentionProvider` 注入并返回 disposer；`mica-ui` 不直接扫描工作区文件。
- Runtime 到 UI 的映射由应用层或 adapter 完成。
- 组件应尽量通过公开 store 和 props 获取状态，避免隐式耦合应用单例。
- 新增交互面板优先复用 `bottom/` 和 `primitives/` 中的基础组件。

## 目录说明

- `app/`：Ink 应用根组件与启动欢迎页。
- `conversation/`：消息列表和 Markdown 渲染。
- `input/`：终端输入组件与输入状态。
- `bottom/`：底部面板、下拉菜单和 agent turn log。
- `panels/`：状态栏、消息栏和运行日志。
- `hooks/`：UI 刷新和布局相关 hooks。
- `primitives/`：通用基础 UI 组件。
- `utils/`：输入解析和格式化工具函数。
- `agentTurnLogItems.tsx`：agent turn log 的展示项定义。
- `types.ts`：UI 公开类型。
- `theme.ts`：终端 UI 主题定义。
- `ink.d.ts`：Ink 类型补充声明。
- `index.ts`：公共 API 聚合导出。
