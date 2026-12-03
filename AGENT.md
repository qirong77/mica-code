# Mica Code Agent 手册

本文件由 `packages/mica-agent/prompt/index.ts` 注入系统提示词的 `<project-instructions>`，每次请求都会发送。它只放**每次都适用的硬规则**、**调试边界**与**模块路由**；具体链路在同目录的 `agent/*.md`，改代码前按路由读对应文件，不要凭记忆。涉及 UI 的改动，默认按「隔离数据目录 + 隔离端口 + 可验证证据」处理，不把用户正在使用的实例当作预览环境。

优先级低于系统、开发者与当前用户指令；与代码不一致时以代码为准，并在同次变更里修正对应文件。

## 0. 这个仓库是什么、在哪里开发

**这是一个独立的 SQLite / 云端重构仓库，不是 `~/Desktop/mica-code` 的分支工作区。**

- 路径：`/Users/qironglin/Desktop/mica-code-sqlite`
- 分支：`refactor/sqlite-cloud-architecture`（今后新架构开发都在这里）
- 旧仓库 `/Users/qironglin/Desktop/mica-code` 是本地 JSON session + 文件同步的旧形态，只作为对照参考，不在这里改，也不要把它当作回滚目标。

两个仓库共享同一份代码来源，但持久化形态、服务边界和目录布局已经不同：这里没有本地 session JSON、没有本地配置 JSON、没有文件同步插件路径。跨仓库复制代码时，只复制"与存储无关"的部分；存储相关的代码照本仓库的约定重写，不做兼容层。

远程服务器上跑的是本仓库 `apps/session-service` 的部署副本，部署方式与连接方式见第 3 节。

## 1. 硬规则

- 改前看 `git status --short`，保留工作区里已有的改动。禁止**任何把工作区文件换成 HEAD / 索引版本**的手段（`git checkout -- <path>`、`git restore`、`git show HEAD:<path> > <path>`、`git stash` 及其 pop/apply），以及 `git reset --hard`、强推、批量删除与 `--no-verify`。
- 工作区不是本会话独占：同一目录可能还有别的 Mica 会话、别处起的 agent、用户自己的手改。`git status` / `git diff` 不记录作者，「本轮开始时工作区是干净的」推不出「现在的改动都是我的」；归属不清时先查 `session_peers`（同 cwd 的会话 + 它们本轮写过的文件）。不属于本次任务的改动只能报告，不能回滚、还原、stash、discard 或格式化。
- 只改任务相关文件，不顺手格式化、重命名或重构；只格式化自己改过的文件。
- 在工作区里直接改，不建分支、不提交、不推送、不做合并提交，除非用户明确要求。
- 改完不构建、不重启——什么时候构建、要不要重启由用户自己决定（命令见 `agent/build.md`）。
- UI 改动需要查看效果时，使用 `agent/build.md` 的独立 Web 预览方案：必须同时隔离 `MICA_HOME`、`MICA_DESKTOP_USER_DATA`、`MICA_DESKTOP_PORT`、`MICA_LOG_DIR` 与 renderer 来源，预览端口不得使用当前实例端口；只在用户要求预览或验证确实需要时启动，结束后停止服务。不要把临时预览进程、个人会话或默认 `~/.mica` 当作验证证据。
- 用户要求查看 UI 时，必须打开真实项目入口和真实页面装配；禁止另写 mock / 静态 HTML / 临时 React「预览页」冒充项目效果。真实页面无法启动时如实说明，不得用自制页面替代（细则见 `agent/build.md`）。
- 搜索用 `rg`，默认排除 `temp/`、`.backups/`、`node_modules/`、`dist/`、`out/`。
- 验证只跑到「与改动最接近」为止：针对性单测 + `bun run typecheck`。不跑全量测试、全量 lint 与真实子进程 E2E，除非用户要发布或明确要求（尺度见 `agent/build.md`）。
- 临时复现用隔离的 `MICA_HOME`；起桌面实例还要独立 `MICA_DESKTOP_USER_DATA`、`MICA_DESKTOP_PORT` 与 `--user-data-dir`。
- 界面探针要反复看就放 `apps/desktop/.probe/<名字>/`，纳入 git、附运行方式；一次性的探针、复现脚本与临时测试统一放 gitignore 的 `temp/` 下，不落到仓库其它位置，用完即删，交付前 `git status --short` 确认无残留。
- 用户要求构建时按 `agent/build.md` 的命令做：构建只产出新产物，不会让运行中的实例自我重载；什么时候重启由用户自己决定。
- 产品能力优先做成插件：内核里不出现具体插件名词，插件也不靠改别人的数据伪造界面。
- 插件系统本身仍在迭代：现有 `PluginContext` 承载不了时先重构能力面，再在新机制上实现；不为单个插件在宿主里写死分支（见 `agent/plugins.md`）。
- 不为旧形态保留兼容分支：改了数据形态、目录布局、协议字段或插件格式，就删掉旧的解析、回退与迁移代码；旧形态直接报「这个形态不再支持」，让用户重来。
- prompt、skills 索引与工具描述参与 prompt cache 前缀，改时保持前缀稳定。
- 文档与代码同次更新：改到 `agent/**` 的架构 / 路径 / 命令 / 配置 / 协议 / 流程 → 改对应文件；用户可见命令 → 根 `README.md`、`packages/mica-builtin-commands/README.md`、`apps/website/src/pages/docs/commands.astro`；公共 API → `packages/README.md` 与包 README；插件系统 → `plugins/README.md`。

## 2. 模块路由

| 文件                    | 改这些之前读它                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `agent/architecture.md` | 代码地图、包职责、跨包依赖、新包或新 app                                                          |
| `agent/cli-runtime.md`  | CLI 启动、turn 循环与队列、重试与中止、provider adapter、prompt 拼装、模型档位                    |
| `agent/storage.md`      | 配置、会话快照字段、索引、turn lock、任何持久化形态                                               |
| `agent/headless.md`     | `mica app-server`、Codex 协议与 `mica/*` 通知、headless turn                                      |
| `agent/plugins.md`      | 插件系统与能力面、清单驱动的界面、命令、工具、MCP、skills、数据迁移                               |
| `agent/agents.md`       | 子代理、压缩、运行观察                                                                            |
| `agent/desktop.md`      | 桌面端三层边界、对话与输入、统计、文件 / Git / 侧栏、受控浏览器与终端、日志与性能                |
| `agent/ui.md`           | Ink 组件、配置页、共享控件、主题、移动端与界面审查清单                                            |
| `agent/build.md`        | 构建与发布命令、测试项目、验证尺度、对外文档                                                      |

## 3. 云服务（Session Service）

云模式的事实来源是独立的 Session Service：一个进程绑定一个 `USER_ID`，每个用户在磁盘上有一个 SQLite 库和一个明文对象目录。客户端通过 HTTP 访问，不直接打开数据库。

### 3.1 本地起服务

```sh
DATA_ROOT="$PWD/temp/session-data" \
HOST=127.0.0.1 PORT=9877 USER_ID=default-user \
MICA_SESSION_SERVICE_TOKEN=<可选> \
  bun apps/session-service/src/main.ts
```

数据落在 `$DATA_ROOT/users/<USER_ID>/`：

```text
session.sqlite3        会话、轮次、消息/分片、用量、压缩记录、租约、对象引用、变更日志、插件状态、app_settings
objects/<前两位>/<sha256>   明文对象文件（图片、大工具结果、附件）
```

环境变量：`DATA_ROOT`、`HOST`、`PORT`、`USER_ID`、`MICA_SESSION_SERVICE_TOKEN`（非空才要求 Bearer）、`MAX_BODY_BYTES`、`OBJECT_MAX_BODY_BYTES`。详见 `apps/session-service/README.md`。

### 3.2 客户端接入

```sh
MICA_SESSION_SERVICE_URL=http://127.0.0.1:9877 \
MICA_SESSION_SERVICE_TOKEN=<和服务端一致> \
  bun apps/cli/src/index.ts exec "..."      # exec / app-server / compact / TUI 同一套
```

- 设置 `MICA_SESSION_SERVICE_URL` 即进入云模式：session 与配置都只走服务，进程退出后从云端恢复，本地不留 session/配置副本。未设置时不会自动回落到本地 JSON。
- 桌面端还要 `MICA_CLI_PATH` 指向本仓库的 CLI 入口；宿主会核对服务声明的 `sessionStorage: cloud-sql-v1` capability。
- 服务地址只允许 HTTPS，或回环地址上的 HTTP。

### 3.3 远程服务器

| 项目 | 值 |
| --- | --- |
| 主机 | `123.56.109.230` |
| 运维脚本接口 | `POST http://123.56.109.230:9100/shell/script`，body `{"script":"...","cwd":"/opt/...","timeout":20000,"shell":"/bin/bash"}`，返回 `{ok, data:{stdout,stderr,exitCode}}` |
| 部署目录 | `/opt/mica-session-service/app`（`apps/session-service` 与 `docs` 的副本，不是 git 仓库） |
| 运行时 | `/opt/mica-session-service/bin/bun` |
| 服务单元 | `mica-session-service.service`（`User=mica-session`，`Restart=on-failure`，`UMask=0077`） |
| 监听 | `127.0.0.1:9877`（只回环，未做公网反向代理） |
| 数据 | `DATA_ROOT=/var/lib/mica-session-service/data`，`USER_ID=default-user` |
| 鉴权 | 单元里没有设置 `MICA_SESSION_SERVICE_TOKEN`，服务只在回环可用 |

运维脚本接口本身没有鉴权，只当运维通道用：不要在里面贴 API key、会话正文或 token。

**部署一次改动**：

1. 先备份数据目录，不要跳过：

   ```sh
   tar -C /var/lib/mica-session-service -czf /var/backups/mica-session-data-$(date +%s).tgz data
   ```

2. 本地把 `apps/session-service/src`（必要时连 `README.md`、`docs/cloud-session-architecture.md`）传到 `/opt/mica-session-service/app/` 对应位置，属主保持 `mica-session:mica-session`。
3. `systemctl restart mica-session-service`，然后确认：

   ```sh
   systemctl is-active mica-session-service
   curl -s http://127.0.0.1:9877/health
   ```

4. 用合成数据跑一次 create → append → usage → compact → delete，再收尾。

**禁止**：删除或重建 `/var/lib/mica-session-service/data`（里面是真实用户数据）；在没有备份的情况下改 schema；把测试数据写进生产数据目录。要试新 schema 就换 `DATA_ROOT` 起临时实例。

## 4. 云架构要点

完整方案见 `docs/cloud-session-architecture.md`，这里只列改代码时必须遵守的边界：

- **正文与账单分离**：`messages` / `parts` 是可删除的会话正文；`usage_events`、`turns`、`compaction_runs` 不随压缩删除。压缩是一次事务内的硬删除，删完只留数量与字节统计，不保留可回读的旧正文。
- **大对象在对象存储**：图片、附件、超长工具输出按内容 SHA-256 存明文文件，库里只留 hash / mime / size / 引用；最后一个引用消失后才回收文件。
- **写入要带租约与 revision**：正文写入要求 `leaseId` + `expectedRevision`；冲突返回 409，不合并、不覆盖。
- **本地不留事实**：云模式下不写 `sessions/`、`session-index.json`、`usage-ledger.jsonl`、turn lock，也不写 `config.json`；配置与提示词控制存在 `app_settings` 里（`config`、`prompt-controls` 两个 key，带 revision）。没有 `MICA_SESSION_SERVICE_URL` 的本机模式用同一份 key/revision 语义，落在 `$MICA_HOME/settings.sqlite3`；**两种模式都没有 JSON 配置文件**，配置页展示的位置是 `settings://config`。
- **不为旧形态留兼容**：改了表结构、字段或目录布局就直接改，旧数据报"不再支持"，不写迁移分支。
- **数据库保持可移植**：显式 UUID/ULID、毫秒时间戳、JSON 存 TEXT、事务与 CAS 封装在 Repository；SQLite 只是当前 adapter，PostgreSQL 是下一个 adapter，不是已支持后端。

同一件事的约束只写在一个模块里，本文件不复制正文——两处都写必然漂移。独立端口、UI 调试步骤与验证证据统一维护在 `agent/build.md`，桌面运行时的架构事实仍维护在 `agent/desktop.md`。
