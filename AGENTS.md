# Mica Code Agent 手册

本文件由 `packages/mica-agent/prompt/index.ts` 注入系统提示词的 `<project-instructions>`，每次请求都会发送。它只放**每次都适用的硬规则**、**调试边界**与**模块路由**；具体链路在同目录的 `agent/*.md`，改代码前按路由读对应文件，不要凭记忆。涉及 UI 的改动，默认按「隔离数据目录 + 隔离端口 + 可验证证据」处理，不把用户正在使用的实例当作预览环境。

优先级低于系统、开发者与当前用户指令；与代码不一致时以代码为准，并在同次变更里修正对应文件。

## 0. 这个仓库是什么、在哪里开发

- 仓库：`github.com/qirong77/mica-code`；在当前工作区开发，主分支是 `main`。
- 旧形态（本地 JSON 会话 + 文件同步）已删除：未配置服务器时会话落本地 SQLite，配置 mica-server 时走云端 Session Service，两条路径都读同一套 `packages/mica-session` 抽象。没有兼容层，也不要为旧形态补回退分支。
- 默认值回到和上游一致：运行时端口 `8787`、Config Web `13987`、Session Service 本地默认 `8787`、配置与会话目录 `~/.mica`、桌面 userData `mica-code-app`。改端口只改 `packages/mica-web-shared/runtime-port.js`，改目录只改 `packages/mica-config/brand.ts` 与 `mica.build.env`，别在别处另抄字面量。

远程服务器上跑的是本仓库 `apps/session-service` 的部署副本，部署方式与连接方式见第 3 节。

**另一个仓库 `qirong-application` 放的是只读看板 `apps/mica-server`。** 两边只通过 HTTP 契约和约定的数据目录打交道：

- 看板读 `/var/lib/mica-session-service/data`、探 `127.0.0.1:9877/health`，走 `mica-server-api` 自己的前缀；
- 本仓库不 import 对方源码、不拼对方仓库路径，对方也不 import 本仓库代码；
- 会话正文、usage、对象存储的事实始终在本仓库的 Session Service 里，看板只是只读投影。

## 1. 硬规则

- 改前看 `git status --short`，保留工作区里已有的改动。禁止**任何把工作区文件换成 HEAD / 索引版本**的手段（`git checkout -- <path>`、`git restore`、`git show HEAD:<path> > <path>`、`git stash` 及其 pop/apply），以及 `git reset --hard`、强推、批量删除与 `--no-verify`。
- 工作区不是本会话独占：同一目录可能还有别的 Mica 会话、别处起的 agent、用户自己的手改。`git status` / `git diff` 不记录作者，「本轮开始时工作区是干净的」推不出「现在的改动都是我的」；归属不清时先查 `session_peers`（同 cwd 的会话 + 它们本轮写过的文件）。不属于本次任务的改动只能报告，不能回滚、还原、stash、discard 或格式化。
- 只改任务相关文件，不顺手格式化、重命名或重构；只格式化自己改过的文件。
- 在工作区里直接改，不建分支、不提交、不推送、不做合并提交，除非用户明确要求。
- 改完不构建、不重启——什么时候构建、要不要重启由用户自己决定（命令见 `agent/build.md`）。
- **UI 改动默认在交付前起好独立 Web 预览**：按 `agent/build.md` 的方案同时隔离 `MICA_HOME`、`MICA_DESKTOP_USER_DATA`、`MICA_DESKTOP_PORT`、`MICA_LOG_DIR` 与 renderer 来源，预览端口不得使用当前实例端口，并把真实页面地址直接交给用户检查——不必等用户先开口要求；用户要求预览时当然同样照做。环境确实起不来（构建失败、端口不可用）就如实说明原因。结束后停止服务。不要把临时预览进程、个人会话或默认 `~/.mica` 当作验证证据。
- 预览必须打开真实项目入口和真实页面装配；禁止另写 mock / 静态 HTML / 临时 React「预览页」冒充项目效果。真实页面无法启动时如实说明，不得用自制页面替代（细则见 `agent/build.md`）。
- 搜索用 `rg`，默认排除 `temp/`、`.backups/`、`node_modules/`、`dist/`、`out/`。
- 验证只跑到「与改动最接近」为止：针对性单测 + `bun run typecheck`。不跑全量测试、全量 lint 与真实子进程 E2E，除非用户要发布或明确要求（尺度见 `agent/build.md`）。
- 临时复现用隔离的 `MICA_HOME`；起桌面实例还要独立 `MICA_DESKTOP_USER_DATA`、`MICA_DESKTOP_PORT` 与 `--user-data-dir`。
- 不维护独立的界面探针、演示页或样例入口；临时复现脚本只放 gitignore 的 `temp/`，用完删除。界面验证直接使用真实页面装配、隔离运行时与隔离数据，交付前 `git status --short` 确认无残留。
- 用户要求构建时按 `agent/build.md` 的命令做：构建只产出新产物，不会让运行中的实例自我重载；什么时候重启由用户自己决定。
- 产品能力优先做成插件：内核里不出现具体插件名词，插件也不靠改别人的数据伪造界面。
- 只对齐通用标准：项目指令只读当前工作目录的 `AGENTS.md` 一个文件；Skill 用 `SKILL.md`；对外协议用 MCP 与 Codex app-server。`.claude`、`.cursor` 这类厂商私有入口不做兼容，需要支持时按通用规范改写，不在宿主里加分支。
- 插件系统本身仍在迭代：现有 `PluginContext` 承载不了时先重构能力面，再在新机制上实现；不为单个插件在宿主里写死分支（见 `agent/plugins.md`）。
- 不为旧形态保留兼容分支：改了数据形态、目录布局、协议字段或插件格式，就删掉旧的解析、回退与迁移代码；旧形态直接报「这个形态不再支持」，让用户重来。
- prompt、skills 索引与工具描述参与 prompt cache 前缀，改时保持前缀稳定。但**不必为缓存牺牲一切**：该更新的信息照常更新，只要求不做「每轮都动前缀」的频繁失效——会变的内容按低频阈值刷新（例如 Thread 快照在 `thread.md` 闲置超过 1 小时后才替换），并放在插件段末尾（order 大的一端）。
- 文档与代码同次更新：改到 `agent/**` 的架构 / 路径 / 命令 / 配置 / 协议 / 流程 → 改对应文件；用户可见命令 → 根 `README.md`、`packages/mica-builtin-commands/README.md`、`apps/website/src/pages/docs/commands.astro`；公共 API → `packages/README.md` 与包 README；插件系统 → `plugins/README.md`。

## 2. 模块路由

| 文件                    | 改这些之前读它                                                                    |
| ----------------------- | --------------------------------------------------------------------------------- |
| `agent/architecture.md` | 代码地图、包职责、跨包依赖、新包或新 app                                          |
| `agent/cli-runtime.md`  | CLI 启动、turn 循环与队列、重试与中止、provider adapter、prompt 拼装、模型档位    |
| `agent/storage.md`      | 配置、会话快照字段、索引、turn lock、任何持久化形态                               |
| `agent/headless.md`     | `mica app-server`、Codex 协议与 `mica/*` 通知、headless turn                      |
| `agent/plugins.md`      | 插件系统与能力面、清单驱动的界面、命令、工具、MCP 与 skills                       |
| `agent/agents.md`       | 子代理、压缩、运行观察                                                            |
| `agent/desktop.md`      | 桌面端三层边界、对话与输入、统计、文件 / Git / 侧栏、受控浏览器与终端、日志与性能 |
| `agent/ui.md`           | Ink 组件、配置页、共享控件、主题、移动端与界面审查清单                            |
| `agent/build.md`        | 构建与发布命令、测试项目、验证尺度、对外文档                                      |

## 3. 云服务（Session Service）

云模式的事实来源是独立的 Session Service：一个进程绑定一个 `USER_ID`，每个用户在磁盘上有一个 SQLite 库和一个明文对象目录。客户端通过 HTTP 访问，不直接打开数据库。

### 3.1 本地起服务

```sh
DATA_ROOT="$PWD/temp/session-data" \
HOST=127.0.0.1 PORT=9877 USER_ID=default-user \
  bun apps/session-service/src/main.ts
```

数据落在 `$DATA_ROOT/users/<USER_ID>/`：

```text
session.sqlite3        会话、轮次、消息/分片、用量、压缩记录、租约、对象引用、变更日志、插件状态、app_settings、threads
objects/<前两位>/<sha256>   明文对象文件（超长工具结果/历史对象；新图片与附件只在本机）
```

环境变量：`DATA_ROOT`、`HOST`、`PORT`、`USER_ID`、`MICA_SESSION_SERVICE_TOKEN`（非空才要求 Bearer）、`MAX_BODY_BYTES`、`OBJECT_MAX_BODY_BYTES`。详见 `apps/session-service/README.md`。
`MICA_SESSION_READ_WORKERS` 控制只读 SQLite 进程数；列表、统计、历史、搜索不能在 HTTP 主线程直接执行。

### 3.2 客户端接入

- 在「设置 → 插件 → mica-server」填写 `serverUrl` 与 `machineName`，无需 token。设备使用 `POST /v1/machines/register` 注册，名称由服务端保证唯一；名称不是身份凭据，仅适用于可信网络，不要将无鉴权端点暴露到公网。
- 图片与上传附件固定只保存在本机；云端编码器不再上传这些文件的字节，只写一条 `localOnly` 占位 part。超过 64 KiB 的文本与工具结果属于对话正文，照旧上传。模型请求仍按原样读取本机图片。
- 没有服务器地址时使用本地 SQLite；云模式的设置读缓存与启动降级是两件事，见 [存储手册](agent/storage.md)。更改地址后须重启宿主，使各入口使用同一存储后端。
- 桌面端还要 `MICA_CLI_PATH` 指向本仓库的 CLI 入口；宿主会核对 app-server 声明的 `sessionStorage: cloud-sql-v1` capability。
- 插件的 `serverUrl` 支持 HTTP 或 HTTPS 直连，不发送认证头。独立的 `MICA_SESSION_SERVICE_URL` 覆盖仍只允许 HTTPS 或回环 HTTP，可配 `MICA_SESSION_SERVICE_TOKEN`。

### 3.3 远程服务器

部署、回滚与定时备份只按 [Session Service 手册](apps/session-service/README.md#发布与回滚)执行，不手工覆盖正在运行的源码。需要变更 schema 时先按 [构建手册](agent/build.md#session-service-数据迁移与部署)准备备份与恢复方案。

**禁止**：删除或重建真实数据目录、无备份改 schema、向生产库写测试数据。验证用独立 `DATA_ROOT` 和合成数据；常规代码维护不部署、不连接生产验证。

## 4. 云架构要点

完整方案见 `docs/cloud-session-architecture.md`，这里只列改代码时必须遵守的边界：

- **正文与账单分离**：`messages` / `parts` 是可删除的会话正文；`usage_events`、`turns`、`compaction_runs` 不随压缩删除。压缩是一次事务内的硬删除，删完只留数量与字节统计，不保留可回读的旧正文。
- **大文本对象在服务端**：超长工具输出与对话正文按内容 SHA-256 存明文文件，库里只留 hash / mime / size / 引用；最后一个引用消失后才回收文件。用户图片与上传附件固定只在本机。
- **写入要带租约与 revision**：正文写入要求 `leaseId` + `expectedRevision`；冲突返回 409，不合并、不覆盖。
- **每种模式只有一个事实来源**：本地会话存在 `$MICA_HOME/session.sqlite3`；云模式只从服务恢复，不写本地会话副本。配置与提示词控制用同一套 key/revision 语义，本地落在 `$MICA_HOME/settings.sqlite3`，云端落在 `app_settings`；配置页展示的位置是 `settings://config`。
- **不为旧形态留兼容**：改了表结构、字段或目录布局就直接改，旧数据报"不再支持"，不写迁移分支。
- **数据库边界明确**：服务端唯一支持的数据库是每用户一个 SQLite；显式 ID、毫秒时间戳、事务与 CAS 封装在 Repository，HTTP/API/domain 不直接依赖 `bun:sqlite`。
- **SQLite 读写在 HTTP 线程之外**：列表、统计、meta/history/detail、搜索和 usage 分页走独立只读 Bun 进程池；checkpoint、租约、插件数据、设置和机器登记都走唯一的 writer 进程。HTTP 主进程不打开数据库，写入成功后统一失效读缓存。读写进程都有超时看门狗，writer 异常由 systemd 整体重启。
- **云后端只在启动选择**：插件路径装载失败并决定启用本地时，显式告警，派生进程跟随父进程；不迁移数据，不在运行中切换。显式 `MICA_SESSION_SERVICE_URL` 不参与后端降级。设置缓存与登记失败的处理见 [存储手册](agent/storage.md#配置)。

同一件事的约束只写在一个模块里，本文件不复制正文——两处都写必然漂移。独立端口、UI 调试步骤与验证证据统一维护在 `agent/build.md`，桌面运行时的架构事实仍维护在 `agent/desktop.md`。
