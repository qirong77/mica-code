<p align="center">
  <img src="./apps/desktop/resources/icon.svg" width="88" height="88" alt="Mica Code">
</p>

<h1 align="center">Mica Code</h1>

<p align="center">
  <strong>从一个想法，到可运行的代码。</strong><br>
  源码公开、缓存优先的 AI 编程工作区。连接你的模型，把工作接着做完。
</p>

<p align="center">
  <a href="https://qirong77.github.io/mica-code/">官网</a> ·
  <a href="https://qirong77.github.io/mica-code/docs/">文档</a> ·
  <a href="https://qirong77.github.io/mica-code/docs/getting-started/">快速开始</a> ·
  <a href="https://github.com/qirong77/mica-code/releases/latest">CLI 下载</a> ·
  <a href="https://github.com/qirong77/mica-code/issues">问题反馈</a> ·
  <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/qirong77/mica-code/actions/workflows/build-binaries.yml"><img alt="Build" src="https://github.com/qirong77/mica-code/actions/workflows/build-binaries.yml/badge.svg"></a>
  <a href="https://github.com/qirong77/mica-code/actions/workflows/deploy-pages.yml"><img alt="Docs" src="https://github.com/qirong77/mica-code/actions/workflows/deploy-pages.yml/badge.svg"></a>
  <img alt="Node.js 22.19+" src="https://img.shields.io/badge/Node.js-22.19%2B-334155?labelColor=17212d">
  <a href="https://github.com/qirong77/mica-code/releases"><img alt="CLI: macOS / Linux" src="https://img.shields.io/badge/CLI-macOS%20%2F%20Linux-087d96?labelColor=17212d"></a>
  <img alt="Desktop: Electron + React" src="https://img.shields.io/badge/Desktop-Electron%20%2B%20React-087d96?labelColor=17212d">
</p>

Mica Code 是一个可以实际动手的 coding agent：阅读项目、修改代码、运行命令和测试，再把过程与结果交给你审阅。它不绑定某一家模型服务，也不限定入口——在终端 TUI、桌面与 Web 工作区、手机或 Headless API 里，推进同一件事。

<p align="center">
  <img src="./images/app-chat.png?v=3bcd4ffe" width="1100" alt="Mica 工作区：在示例项目中查看任务过程、代码与验证结果">
</p>
<p align="center"><sub>截图来自真实运行时。</sub></p>

## 能力一览

| 模块       | 你能得到什么                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 入口       | 终端 TUI · 桌面与 Web 工作区 · 手机与远程访问 · `mica exec` / `mica app-server`                                              |
| 模型       | 任何支持工具调用的兼容服务：Chat Completions、Responses、Anthropic Messages、Google Generative AI 四种协议，模型列表手动配置 |
| 工作方式   | 搜索与引用文件、修改代码、运行 Shell 或交互式终端、查看真实输出；需要时分派子代理并行探索、实现与审查                        |
| 上下文     | 缓存优先：保持请求前缀稳定，先在本地清理冗长的工具输出，再按需生成模型摘要；`/context` 查看当前占用                          |
| 规则与扩展 | `AGENT.md` 项目指令、Skills、角色、MCP、插件；官方插件 23 个，也能写自己的                                                   |
| 会话       | 默认本地 SQLite（`~/.mica`），或自建 Session Service 云会话；支持恢复、分叉、分享链接与跨设备接续                            |
| 平台       | CLI：macOS / Linux（Apple Silicon、Intel、x64 / ARM64 Linux）；桌面与 Web 从源码运行；Windows 走源码入口                     |

## 文档

按照手头的任务选择入口，完整目录见 [Mica 文档](https://qirong77.github.io/mica-code/docs/) 与 [docs/README.md](./docs/README.md)。

| 我想……                 | 从这里开始                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安装并连接模型         | [快速开始](https://qirong77.github.io/mica-code/docs/getting-started/) · [模型与配置](https://qirong77.github.io/mica-code/docs/configuration/)                                                                                 |
| 在工作区中完成任务     | [日常开发流程](https://qirong77.github.io/mica-code/docs/workflows/) · [桌面与浏览器](https://qirong77.github.io/mica-code/docs/desktop/) · [命令与快捷键](https://qirong77.github.io/mica-code/docs/commands/)                 |
| 连接其他设备或扩展能力 | [远程与手机访问](https://qirong77.github.io/mica-code/docs/remote-access/) · [插件与能力管理](https://qirong77.github.io/mica-code/docs/plugins/) · [Skills、MCP 与角色](https://qirong77.github.io/mica-code/docs/extensions/) |
| 集成或了解内部设计     | [自动化与协议](https://qirong77.github.io/mica-code/docs/headless/) · [架构概览](https://qirong77.github.io/mica-code/docs/architecture/) · [交互式架构图](https://qirong77.github.io/mica-code/architecture/)                  |

文档以当前仓库源码为准；已发布 CLI 的功能可能有所不同，可用 `mica --version` 查看版本并对照 [Release 说明](https://github.com/qirong77/mica-code/releases)。

## 安装并完成第一个任务

### 1. 安装 CLI

准备 **Node.js 22.19+** 和支持工具调用的模型服务。macOS / Linux 可以安装预构建 CLI（Apple Silicon、Intel、x64 / ARM64 Linux）：

```bash
curl -fsSL https://github.com/qirong77/mica-code/releases/latest/download/install.sh | sh
mica --version
```

预构建 CLI 不需要 Bun。安装器会校验 SHA-256，默认将程序放在 `~/.local/lib/mica`，并创建 `~/.local/bin/mica` 启动器。如果找不到命令，可在当前终端执行 `export PATH="$HOME/.local/bin:$PATH"`，并将其加入 shell 配置。Windows 可使用下方的[源码运行入口](#从源码运行与参与开发)。

### 2. 连接模型

在项目目录启动 Mica，输入 `/config` 打开配置页，填写服务商的 API 地址、API key 和可用的模型 ID，按服务实际支持的接口选择 `openai_chat_completions`、`openai_responses`、`anthropic_messages` 或 `google_generative_ai`。模型请求通过开源 pi-ai 统一适配，支持实时正文、服务端返回的思考内容和工具调用。模型列表需要手动配置。配置页会自动保存有效设置；回到终端后用 `/model` 选择模型。

模型历史统一使用 pi-ai 消息格式。旧的原生历史格式不再支持，也不会在加载时转换。

```bash
cd your-project
mica
```

配置与会话默认保存在 `~/.mica`；需要隔离环境时可设置 `MICA_HOME`。服务商配置、模型默认值和排查方法见[模型与配置](https://qirong77.github.io/mica-code/docs/configuration/)。

### 3. 给它一个可以验证的任务

> 阅读项目结构，找出测试入口。先说明准备如何修改，再为一个边界情况补充测试，运行相关验证，并汇报改动和结果。

执行时可以输入 `@` 引用文件、继续发送补充要求；输入框为空时按 `Shift+←` 撤回待发消息，按 `Ctrl+C` 停止当前任务。完成后查看 diff 和测试输出，再决定下一步。用 `/resume` 可以恢复已有会话。更多操作（包括终端 `/compact` 与桌面「快速压缩」的区别）见[命令与快捷键](https://qirong77.github.io/mica-code/docs/commands/)。

经常重复做的一类任务可以收成一个 Thread：从输入框左下角「+」菜单 → Thread 选一个（命令行里用 `/thread <名字> [本轮要求]`），桌面右侧的 Thread 侧栏会带上主任务、运行路径和约束，收尾自动写一条记录供下一次运行接上。尚无用户或助手消息时可取消绑定，已有对话后不能更换。见 [Thread](./plugins/thread/README.md)。

## 选择你的工作入口

### 桌面与浏览器

项目分组和历史会话、代码编辑器、Git diff、工作区终端、回合日志与用量统计，都可以在同一处查看。桌面应用提供受控浏览器与终端窗口；独立 Web 工作区也提供对话、文件、Git 和工作区终端。

<p align="center">
  <img src="./images/app-turn-log.png?v=0f5503ca" width="1100" alt="Mica 执行记录：示例任务中的工具调用、代码修改与测试输出">
</p>
<p align="center"><sub>截图使用隔离示例数据；界面、运行时和工具调用来自真实装配。</sub></p>

目前 Release 提供的是预构建 **CLI**；桌面与独立 Web 工作区从源码启动。下面以 macOS / Linux 为例，准备 Git、Bun、Node.js 22+ 和 npm。示例将源码 CLI 安装到独立目录，以便与上面的发布版共存：

```bash
git clone https://github.com/qirong77/mica-code.git
cd mica-code
bun install
MICA_NO_RC=1 \
  MICA_INSTALL_PACKAGE_DIR="$HOME/.local/lib/mica-dev" \
  MICA_INSTALL_DIR="$HOME/.local/bin/mica-dev" \
  bun run build
cd apps/desktop
npm install
MICA_CLI_PATH="$HOME/.local/bin/mica-dev/mica" npm run dev
```

打开桌面应用后，在 Settings 配置模型并选择项目目录。桌面与终端默认共享 `~/.mica` 下的配置和会话。桌面会调用已安装的 CLI；修改 CLI 源码后，需要用相同的安装目录重新构建，并继续用 `MICA_CLI_PATH` 指向它。默认执行 `bun run build` 会更新 `~/.local/lib/mica` 和 `~/.local/bin/mica`，可能覆盖已有的发布版入口，还可能修改 shell 配置中的 PATH；上面的 `MICA_NO_RC=1` 避免改动 shell 配置。

需要独立浏览器工作区时，先停止桌面开发进程，或另开一个终端并进入 `apps/desktop`。`npm run build` 也会构建并安装 CLI，因此沿用相同的隔离目录：

```bash
MICA_NO_RC=1 \
  MICA_INSTALL_PACKAGE_DIR="$HOME/.local/lib/mica-dev" \
  MICA_INSTALL_DIR="$HOME/.local/bin/mica-dev" \
  npm run build
MICA_CLI_PATH="$HOME/.local/bin/mica-dev/mica" \
  npm run start:web -- --host 127.0.0.1 --port 8787 --no-share
```

打开启动日志中的地址，通常为 `http://127.0.0.1:8787`。完整构建、平台条件与排查方法见[桌面与浏览器指南](https://qirong77.github.io/mica-code/docs/desktop/)。

### 手机与远程访问

设备与开发机在同一局域网时，在开发机的输入框上方打开 **运行电脑**，用弹窗底部的「局域网访问」开启口令并改掉默认值，再从另一台设备打开弹窗显示的地址；跨网络时把该地址换成已有的 HTTPS 反向代理或隧道入口。模型请求、文件操作和命令仍在开发机上执行。

<details>
  <summary>查看手机布局</summary>
  <p align="center">
    <img src="./images/app-mobile.png?v=1482d98f" width="280" alt="Mica 手机布局：查看示例任务的进度与结果">
  </p>
  <p align="center"><sub>隔离示例项目与模型响应，图中用量为示例数据。</sub></p>
</details>

运行时默认监听 `0.0.0.0:8787`；启用完整远程访问前应修改初始口令 `0000`。分享链接也是访问凭据，可调用运行时 API。仅在本机使用时，可按上面的 Web 命令绑定 `127.0.0.1`。连接步骤和访问范围见[远程与手机访问](https://qirong77.github.io/mica-code/docs/remote-access/)。

### 自动化与客户端集成

如需使用 Session Service，在 **设置 → 插件 → mica-server** 填写服务地址和本机名称，再点击 **连接** 验证登记。同一服务内每台机器需要不同的名称；留空地址使用本地 SQLite。[插件设置与故障排查](plugins/mica-server/README.md)

配置好模型后，在项目目录运行一次任务，或把结构化事件交给其他程序：

```bash
mica exec "检查当前变更，修复问题并运行相关测试"
mica exec --json "分析测试失败原因"
mica app-server
```

`exec` 默认输出文本，`--json` 输出 ThreadEvent JSONL。`app-server` 通过 stdin/stdout 为持续会话提供 Codex v2 风格协议，工具使用宿主的文件与命令环境。支持展示和回答插件提问的客户端可以传入 `--ask-host`。[自动化与协议](https://qirong77.github.io/mica-code/docs/headless/)

两个入口都支持启动元数据：`--title <标题>`（手动标题，自动起标题不会覆盖）、`--thread <名字或 id>`（绑定 Thread）、`--tag <名称或 id>`（可重复，缺少的标签会自动新建）；`--no-save` 不能与它们同用。例如 `mica exec --title "D-Chat 消息处理" --thread 消息处理 --tag 待办 --tag 消息处理 "处理这条消息"`。

想先看看本机有哪些会话正在跑，用 `mica peers`（`--json` 给脚本）：会话宿主拿到运行租约时会自己登记本机记录，所以云模式或离线时同样能用。

## 扩展你的工作方式

- **Skills 与项目指令**：将可复用的流程写入 `.mica/skills/<name>/SKILL.md`，将项目约定放在 `AGENT.md` 或 `AGENTS.md`。
- 在对话里点名 [`scheduled-tasks`](./plugins/scheduled-tasks/README.md) 创建定时任务，或点名 [`create-thread`](./plugins/thread/README.md) 保存可复用的任务上下文。两项都能从桌面输入框的 `/` 补全选择，默认不进入 agent 提示词索引。
- **MCP 与角色**：连接外部服务与工具，为规划、实现或审查选择合适的工作方式。
- **插件与会话能力**：管理官方和用户插件，在会话设置中选择工具、Skills 和 MCP；Capabilities 可查看当前会话实际携带的能力与完整提示词，按插件或段落控制注入并编辑正文。部分插件设置可以按会话覆盖。

常用官方插件（完整清单与开发约定见 [plugins/README.md](./plugins/README.md)）：

| 插件                                               | 作用                                                 |
| -------------------------------------------------- | ---------------------------------------------------- |
| `subagent`                                         | 派生独立的 Mica 会话去干活并持续观测、追问和收尾     |
| `browser-control`                                  | 让模型驱动 Mica 内真实浏览器；附带 Chrome 登录态同步 |
| `terminal-control`                                 | 让模型读写真实交互终端（TUI、REPL、SSH）             |
| `computer-use`                                     | 让模型操作 macOS 桌面：元素树、截图与键鼠            |
| `web-search`                                       | 通过 SearXNG 搜索，再用 `web_fetch` 读页面           |
| `session-compact`                                  | 会话压缩：快速、强力或模型摘要，手动触发             |
| `scheduled-tasks`                                  | 在指定工作目录定时运行 Mica，查看执行记录            |
| `voice-input`                                      | 本机离线的语音输入，转写到草稿                       |
| `session-rename` · `reply-digest`                  | 自动起标题、长回复摘要                               |

会话标签不是插件，是内置能力：在侧栏会话行右键「标签」里勾选 待办 / 稍后 / 参考 或自己新增，
数据在 `$MICA_HOME/session-tags.json`，云端模式下随账号同步。

从[插件与能力管理](https://qirong77.github.io/mica-code/docs/plugins/)或 [Skills、MCP 与角色](https://qirong77.github.io/mica-code/docs/extensions/)开始。

## 架构与源码

| 目录                                                        | 内容                                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [`apps/cli`](./apps/cli)                                    | 交互式终端、`mica exec` 与 `mica app-server`                                              |
| [`apps/desktop`](./apps/desktop)                            | Electron 外壳、Node Web 运行时与 React 工作区 [说明](./apps/desktop/README.md)            |
| [`apps/config-web`](./apps/config-web)                      | 配置页面的浏览器宿主                                                                      |
| [`apps/session-service`](./apps/session-service)            | 独立会话服务：单账号 SQLite + 对象目录，客户端只经 HTTP 访问                              |
| [`apps/website`](./apps/website)                            | 官网与文档站（Astro）                                                                     |
| [`packages/`](./packages)                                   | 运行时、模型适配、工具、插件机制与共享组件，见 [packages/README.md](./packages/README.md) |
| [`plugins/`](./plugins)                                     | 随产品分发的官方插件，见 [plugins/README.md](./plugins/README.md)                         |
| [`docs/`](./docs/README.md) · [`blogs/`](./blogs/README.md) | 设计参考、协议说明与开发记录                                                              |

会话通过统一数据协议落在本地 SQLite 或云 Session Service；终端、桌面与自动化共用同一套模型适配、工具与会话能力。设计细节、模块边界与扩展入口见 [agent/](./agent/) 下的模块文档与[架构概览](https://qirong77.github.io/mica-code/docs/architecture/)。

## 从源码运行与参与开发

准备 Git、Bun 和 Node.js 22+。只运行源码终端时，不需要先安装本机 CLI：

```bash
git clone https://github.com/qirong77/mica-code.git
cd mica-code
bun install
bun run dev
```

开发时可以运行类型检查和相关测试：

```bash
bun run typecheck
bun run test -- packages/mica-agent/prompt/index.test.ts
```

根项目测试使用 Vitest。`bun run build` 会构建并安装本机 CLI，默认影响 `~/.local/lib/mica` 与 `~/.local/bin/mica`；保留发布版时可使用上面桌面示例中的独立安装目录。Windows 请使用 `bun run dev` 源码入口，发布安装器目前面向 macOS / Linux。

应用位于 `apps/`，共享能力在 `packages/`，官方插件在 `plugins/`。修改前阅读[维护者手册](./AGENT.md)，行为变化与文档一起更新。

## 参与贡献

- 提交前先搜索是否已有相同 issue；反馈问题时请附上 Mica 版本、系统、使用入口（CLI / 桌面 / Web）与复现步骤。
- **不要**粘贴 API key、会话内容、订阅地址或任何个人访问凭据。
- 代码改动请运行 `bun run typecheck` 与相关测试；网站或文档改动请运行 `apps/website` 的 `bun run check` 与 `bun run format:check`。
- 文档按「产品介绍放 README 与官网首页、操作步骤放官网文档源码、设计细节放 `docs/` 与包 README」维护，完整约定见 [docs/README.md](./docs/README.md#文档维护) 与 [AGENT.md](./AGENT.md)。

## 致谢

Mica Code 建立在不少开源工作之上：模型访问层使用 [pi-ai](https://github.com/earendil-works/pi)；终端界面基于 vendored 的 [Ink](https://github.com/vadimdemedes/ink)；官网与配置界面使用 [Astro](https://astro.build/)、[React](https://react.dev/) 与 [Arco Design](https://arco.design/)；桌面工作区基于 [Electron](https://www.electronjs.org/) 与 [Monaco Editor](https://microsoft.github.io/monaco-editor/)。
