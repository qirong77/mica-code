# 构建、验证与交付

## 常用命令

### 仓库根目录（CLI）

```bash
bun install
bun run dev
bun run typecheck
bun run test -- <测试文件>   # Vitest；根项目不要用 bun test
bun run test:unit          # 只跑 unit project（进程内单测，并行）
bun run test:process       # 只跑 process project（真实子进程 E2E，文件串行）
bun run test:session-service # Bun 运行时下的 Session Service SQLite / HTTP 测试
bun run build              # typecheck → 单二进制编译 → 安装本地入口
bun run build:config-web   # 配置页产物 + generatedStaticAssets.ts
bun run format             # 全仓格式化；局部任务只格式化改动文件
```

`bun run build` 产出 `dist/mica`，默认安装到 `~/.local/lib/mica`；`~/.local/bin/mica` 是薄 launcher。`postbuild` 走 `scripts/install.mjs`。

### Desktop（`apps/desktop/`）

```bash
npm install
npm run dev                # 构建运行时后启动 Electron + Vite
npm test                   # bun test，4 worker 并行，覆盖 host / renderer / main
npx eslint src/
npm run build              # 并行：根 CLI 构建 + 外壳 + Web 运行时
npm run build:server       # 只重建 out/server
npm run build:app          # build + 无签名打包 + 本机证书快速签名（约十几秒）
npm run pack:app           # 只跑 electron-builder --dir 且强制不签名
npm run sign:app           # 用本机自签证书给已打出的 .app 签名
npm run build:mac          # 再打 DMG + zip（发布用；打包与压缩占 20s 以上）
npm run start:web          # 运行已构建的 Web 运行时
```

`build:app` 之前会执行根 `bun run build`：桌面端经 `resolveMicaExecutable()` 使用 `~/.local/bin/mica`，不刷新 CLI 就会连到旧二进制。`build:app` / `pack:app` 的 `electron-builder --dir` 目录包仅用于本机运行和调试。

## UI 改动的独立端口预览

UI 改动**默认在交付前**启动一个**独立 Web 运行时**并把地址交给用户检查，不必等用户开口要求（用户主动要求预览时同样照做）。它不要连接当前正在使用的桌面实例，与项目使用同一份构建产物和 renderer，差异只在运行时端口、用户数据、日志和会话目录；这样可以复现真实页面，又不会污染用户会话或抢占当前实例。配置页相关的改动用 `bun run build:config-web` 后起 `apps/config-web` 的真实页面（隔离 `MICA_HOME` 与端口）同样算真实入口；如果本轮同时改了桌面端 renderer，则按下面的标准隔离启动起 Web 运行时。环境确实无法启动（构建失败、端口不可用）时如实说明阻塞原因，不拿 mock 顶替。

**给用户查看时必须打开真实项目页面。** 使用项目实际入口、页面装配和包含本轮改动的 renderer；可使用隔离运行时和测试数据，但不得新建 mock、静态 HTML 或临时 React 页面，也不能用探针替代真实页面验收。真实页面无法启动或缺少必要数据时，直接说明阻塞原因。

主对话区要一次看全各种块的形态（摘要、压缩、通知、思考、计划、后台/等待任务、排队、Ask 等）时，用仓库内的基线脚本 `apps/desktop/scripts/ui-forms/`（种子会话 + 本地 mock provider + drive，形态清单和跑法见该目录 README）：落盘形态走真实 `SessionStore`，运行期形态由 mock provider 驱动真实 app-server 跑一轮，仍然是真实页面装配。改主对话区 UI 后顺手在该页核对并更新它的形态清单。

### 标准隔离启动

从仓库根目录执行以下模板。端口仅作为示例，若被占用就换成另一个未占用端口，并以启动日志中的 `ready` 行为准：

```bash
set -eu
export MICA_HOME="$PWD/temp/ui-preview-home"
export MICA_DESKTOP_USER_DATA="$PWD/temp/ui-preview-user-data"
export MICA_DESKTOP_PORT=8899
export MICA_DESKTOP_HOST=127.0.0.1
export MICA_LOG_DIR="$PWD/temp/ui-preview-logs"
export MICA_DESKTOP_RENDERER="$PWD/apps/desktop/out/renderer"
mkdir -p "$MICA_HOME" "$MICA_DESKTOP_USER_DATA" "$MICA_LOG_DIR"
unset MICA_BROWSER_URL MICA_BROWSER_SOCKET MICA_TERMINAL_URL MICA_TERMINAL_SOCKET
npm --prefix apps/desktop run build:server
node apps/desktop/out/server/index.mjs --host "$MICA_DESKTOP_HOST" --port "$MICA_DESKTOP_PORT"
```

另开终端验证，不要只看进程是否存在：

```bash
curl -fsS "http://127.0.0.1:$MICA_DESKTOP_PORT/api/health"
open "http://127.0.0.1:$MICA_DESKTOP_PORT/"
```

若只修改 renderer，先确认 `apps/desktop/out/renderer` 已包含本轮源码；必要时在 `apps/desktop` 运行 `npx electron-vite build --ignoreConfigWarning`，但不要借此覆盖用户安装目录。若需要实时 HMR，使用项目已有的 `npm run dev` 体系并显式给 Vite / runtime 分配不同端口；仍必须保留上述隔离环境，不能把 Vite 代理到默认 8787。

### 让预览加载真实会话与配置

用户希望在预览里看到自己的真实会话和配置时，**只读复制**，不让预览进程直接挂到真实目录上：真实 `~/.mica` 的会话库、图片和文件历史可能有若干 GB，不允许被预览写入。

- 配置与会话只经数据层复制：`settings.sqlite3` 用 `sqlite3 .backup` 生成一致性副本，`session.sqlite3` 同理；会话量太大时通过本地 `SessionStore` 只导出最近 N 条到隔离数据库，不解析或拼装旧 JSON。其余可复制 `plugin-settings/`、`plugin-skills/`、`plugin-roles/` 与桌面 `userData/` 里的侧栏布局。
- 不复制 `backups/`、`images/`、`file-history/`、`cache/`、`plugin-data/`；临时脚本放 `temp/`，复现方式写进交付说明。
- 副本里含 provider 凭据与真实对话内容，属于本地一次性数据：交付时说明它是副本，收尾时随预览目录一起删除。
- 打开某条真实会话用 `?session=<id>`；会话 id 形如 `20261202T150518Z-pnsp9k`，由隔离的本地 SQLite 或 Session Service 提供。

### 调试约定

1. **先判定范围**：纯逻辑改动不启动 UI 服务；renderer、CSS、页面布局、交互或桌面 Web 路由改动，用户要求预览或验证时才启动独立服务。
2. **先确认身份**：检查 `git status --short` 和 `session_peers`；确认预览使用的 renderer 路径、端口、`MICA_HOME` 和 user-data 都是本轮隔离值。
3. **先健康后页面**：依次核对 `curl /api/health`、启动日志的实际 `host/port`、页面 HTTP 响应，再检查浏览器控制台 / 页面异常。端口连通不等于页面渲染成功。
4. **固定复现条件**：记录视口尺寸、主题、会话 cwd、入口 URL、改动前后现象；临时复现脚本只放 `temp/`，结束即清理。
5. **验证最小闭环**：UI 改动至少做一次目标视口检查；涉及状态或交互时补对应 renderer/host 单测；最后运行 `git diff --check`，必要时再运行 `bun run typecheck`。不以截图代替测试，也不以测试通过代替视觉检查。
6. **证据可追溯**：交付时报告实际 URL、端口、隔离目录、验证命令和结果；如果未启动预览或无法完成视觉检查，明确写出，不把推测当作已验证。
7. **收尾清理**：停止后台服务，确认没有残留监听端口、临时探针或 `temp/` 之外的复现文件；不要清理、回滚或覆盖其他会话的改动。

### 端口与数据隔离规则

- 默认生产/开发运行时端口仍由 `mica-web-shared/runtime-port.js` 和 `MICA_DESKTOP_PORT` 决定；文档不得再维护第二份业务端口常量。
- 预览默认使用 `127.0.0.1:8899`，当前实例若已占用则改用临时端口；禁止自动杀掉占用端口的进程。
- 预览只监听回环地址，除非用户明确要求局域网访问；不打开分享、远程控制或 MCP 入口作为 UI 验证手段。
- 预览必须使用独立 `MICA_HOME` 与 `MICA_DESKTOP_USER_DATA`；禁止让预览进程直接读写用户的默认 `~/.mica`、默认应用 user-data 或当前会话快照。需要真实内容时按上节只读复制到隔离目录。
- runtime 监听 stdin 的 `end` / `close`，一旦触发就 `shutdown('容器已退出')`（`apps/desktop/src/server/index.js`）。后台启动必须让 stdin 保持常开（如 `tail -f /dev/null | node ...`），否则会打印 `ready` 后立刻退出、端口随即消失。
- 长进程使用后台任务启动，使用 `wait_for` 的 `port` / `http` 条件等待就绪；禁止用大数字 `sleep` 代替健康检查。

### macOS 签名

`electron-builder.yml` 里 `mac.identity: mica-codesign` 指向一个**本机自签证书**（`~/.mica/codesign/` + 名为 `mica-codesign` 的钥匙串，密码在 login keychain 的通用密码项里）。这样做的原因是 adhoc 签名的 designated requirement 绑 cdhash，每次重建都变，macOS 的「本地网络」授权会随之失效——表现为进程内访问 `172.x`/`10.x` 4ms 内 `EHOSTUNREACH`，而 launchd 拉起的独立进程同时刻一切正常。

- **本机快速打包不使用 `electron-builder` 自己的签名**：它带 `--timestamp` 向 Apple 时间戳服务器请求，只能走代理的机器上每个二进制都要等超时，整包卡 5–8 分钟。`CSC_IDENTITY_AUTO_DISCOVERY=false` 压不住 yml 里显式写的 identity，要跳过必须用 `-c.mac.identity=null`（`pack:app` 已经这么做）。正式 CI 发布不是这条快速路径，需使用 Developer ID 和标准签名验证。
- `sign-app.sh` 不请求时间戳，几秒签完。它只签 Mach-O（node-pty 的 prebuilds 混着 win32 的 `.node`），顺序是 `.node/.dylib/.so` → framework/嵌套 app（按深度倒序）→ 主 app。
- **跨机器安全**：没有 `mica-codesign` 证书的机器（同事、CI、Linux/Windows）`sign-app.sh` 打印一行说明后退出 0，`electron-builder` 找不到该身份也只是 `skipped macOS application code signing` 并以 0 退出，产物保持 adhoc 签名、可运行。adhoc 只适合本机运行：它的 designated requirement 是 cdhash，每次构建都变。

## 构建

- `mica.build.env` 定义品牌键，同名环境变量优先；改键同步构建文件与本文。
- models.dev 种子用 `bun scripts/update-models-dev-seed.mjs` 刷新。
- 发布链路 `build-binaries.yml`：`checks` / `desktop-checks` 拦住 CLI 二进制构建。
- desktop 用 `apps/desktop/scripts/run-parallel.mjs` 并行跑三份构建；Vite 8 需搭配 electron-vite 6。
- `npm run build:app` = 三份构建 + 强制跳过 electron-builder 签名的 `--dir` 打包 + 本机快速签名，只产出可运行的 `.app`；没有本机证书时签名步骤安全跳过。DMG + zip 走 `npm run build:mac`：`hdiutil` 单压 277MB 的 app 就要 9s，zip 与 blockmap 再加 6s，两者串行约 20s，占整个 `build:mac` 的四分之三。
- 构建产物是唯一的共享点（`~/.local/lib/mica/mica` 与运行中的 `.app` 会被覆盖）：同一台机器上多个会话可能同时构建，动手前先争 `$HOME/.mica/.build-lock`（`mkdir` 自旋，结束 `rmdir`），并在动手前说明会覆盖哪些产物。
- 品牌 SVG 唯一源 `apps/desktop/resources/icon.svg`，位图由 `npm run icons:generate` 生成；只重做网页图标用 `python3 apps/desktop/scripts/generate-icons.py --web-only`（iOS/PWA 图标是满幅不透明方底，maskable 图标按 80% 安全区缩放云朵）。
- 官网架构图只改 `apps/website/architecture/*.architecture.json`，再由 Archify 生成。

### Session Service 数据迁移与部署

生产库可能接近 4 GB。先判断迁移会碰哪些表，不要把所有数据库改动都升级成整库复制：

- `machines`、`app_settings`、`plugin_data` 这类小表的结构变更，迁移前只复制受影响表到同库的
  `*_backup_v<schema>` 表，并保留当前 `schema_migrations`；回滚时恢复这些表即可。不要再对一个
  只执行 `ALTER TABLE machines ...` 的版本做十几分钟的整库在线备份。
- 会重写 `parts`、`messages`、`sessions` 等大表，或需要跨表搬数据时，才做整库一致性快照。快照
  与部署分开执行，不在部署路径里跑第二次全库完整性检查；启动后的 `health`、目标接口和行数/
  版本检查才是部署门禁。
- 每次部署先打包应用目录，再把新 `src` 解到 `src.next`。切换时停服务、原子重命名目录、启动并
  在 60 秒内检查 `health`；失败保留旧目录和表快照，不做原地覆盖。
- 迁移后在服务本机用只读 SQLite 连接检查 `schema_migrations`、目标表列和关键行数，再从公网检查
  `health` 与一个真实只读接口。两步都通过才清理 `src.previous-*` 和临时 tar。
- Schema 迁移与性能回归要分开测：迁移只看结构/数据完整性，缓存、写队列和接口延迟用生产形状的
  数据跑基准，避免为了验证一个删列而阻塞大库上的普通读写。

## 验证

**默认只跑与改动最接近的那一两条单测 + `bun run typecheck`。** 全量 `bun run test`（实测 8 核、load 8–10 的机器上约 4 分钟：unit 43s + process 209s，另加 desktop `npm test` 51s）、`npx eslint src/`（desktop 全量，带缓存约 8s）、`apps/cli/src/cli/app-server.flows.test.ts` 这类真实子进程 E2E 只在发布前、跨慢套件改动或用户明确要求时跑；不要用长测试兜底，也不要为「更保险」重复跑同一批。

- 局部改动跑相关测试 + `bun run typecheck` + `git diff --check`。
- `bun run test` 走 `scripts/run-tests.mjs`：先 `scripts/prune-test-temp.mjs` 清掉 `os.tmpdir()` 下过期的 `mica*` 测试目录（保留 `mica-tasks`，`MICA_TEST_TEMP_MAX_AGE_HOURS` 默认 6h），再串行跑 unit、process 与 Bun 下的 `apps/session-service`；前一段失败就跳过后面的慢段。Session Service 直接依赖 `bun:sqlite`，不能在 Node/Vitest 里冒充它的运行时。`test/globalSetup.ts` 用 `MICA_TEST_ROOT` 作整轮唯一的临时根并在结束时删除；worker 是被直接杀掉的，`setupFiles` 里的 exit 钩子不会触发，清理只能放在 globalSetup。
- 测试分两个 project（`vitest.config.ts`）：`unit` 是进程内单测、按文件并行；`process` 是真实子进程 / PTY / TUI 的 E2E，文件串行、文件内用例并发。慢的根源是每个用例 spawn 一次真实 `mica`（冷启动 1–1.5s），所以新增 E2E 用例要用 `it.concurrent` 语义（每用例自带 mock provider 与 `MICA_HOME`），不要把 `process` 项目丢回并行池：它和 unit 的 worker 抢 CPU 时会打挂 turn lease 这类时序敏感用例。
- `testTimeout` 显式给定而不是沿用 Vitest 默认 5s：unit 里有真实 git 仓库与文件 I/O，process 的 PTY 用例内部就按 20s 等待。机器一忙（多个 worker + 开发者自己的进程）5s 会打挂与代码无关的用例。desktop 的 `npm test` 同理显式给 `--timeout=20000`：那里的 git 夹具用例常态就要 3–8s，沿用 bun 默认 5s 会随机报「timed out after 5000ms」。并发上限：`unit` 的 `maxWorkers` 固定 4（6 个实测有 7 个用例超时）；`process` 的 `maxConcurrency` 是 6（实测 3 → 6 把整轮 397s 压到 209s，失败数不变）。
- desktop 的 `npm test` 通过 `scripts/run-tests.mjs` 用 `--parallel=4` 执行；`npm test -- <测试文件>` 可只跑指定文件。启动 Bun 前设置 `GIT_CONFIG_GLOBAL` 为系统空设备，PATH 前置只含 `git → /usr/bin/git` 的临时目录，结束后清理。隔离必须在父进程完成：Bun 并行 worker 内 preload 对 `process.env` 的修改不会进入未显式传 `env` 的子进程，单靠 `test-setup.js` 仍会执行本机 hooks。preload 为直接运行的串行 `bun test` 保留相同隔离。
- desktop 的 `test-setup.js` 将 React、JSX runtime、React DOM 与 server renderer 指向根依赖的真实实现，与 Vite 的 dedupe 对齐，避免共享 UI 从根加载 React、测试 renderer 从 desktop 加载另一份而报 invalid hook call。
- `app-server.flows.test.ts` 用本地 mock provider，无需真实 key；resume 用隔离 `MICA_HOME`。
- 允许使用用户真实 Mica 配置中的 API 做少量、与当前改动直接相关的冒烟测试、复现和验证，无需逐次征求同意；仍使用隔离的 `MICA_HOME`，不改写原配置、不输出凭据，临时凭据副本用完清理。控制实际 API 请求总量，计入工具迭代、重试及 helper/subagent 请求；大量请求（批量评测、压力测试、长循环或大规模并发）必须先说明目的、预计请求量与成本范围，并取得用户同意，不能拆成多批少量请求绕过。
- desktop 改动按改动面跑：`npm test`（host / renderer / main 全量）在收尾时可省，改到哪一侧就只跑那一侧（`bun test src/host` 等）；新增运行时依赖另构建 server 验证自包含（`npm run build:server`）。
- 浏览器与终端控制必须真窗口验证，单测不能替代。
- 起测试实例要同时给 `MICA_HOME` / `MICA_DESKTOP_USER_DATA` / `MICA_DESKTOP_PORT` 与独立 `--user-data-dir`。
- 长进程放后台任务，用 `wait_for`（http / port / 文件）等就绪，不用大数字 `sleep` 硬等。
- 判断服务不可用先看证据（curl、lsof、日志 ready 行）；整页空白先查渲染期异常。

## 对外文档与视觉素材

- README 面向使用者；`docs/` 放稳定设计；`apps/website` 是官网；`blogs/` 是开发记录；包 README 只讲单包 API 与边界。
- 对外文案不依赖个人路径与未公开项目；不写虚构成果或无证据排行。截图必须截自真实页面装配，并在需要时明确标注隔离示例数据。
- 命令表必须与代码一致（`ALLOW_DURING_TURN_COMMANDS` 与 `allowDuringTurn`），新增/删除命令同步 README、命令页与 `packages/mica-builtin-commands/README.md`。

## 隔离插件 Web 运行时

桌面 renderer 的 `pluginWebAssets()` 自动构建提供 `plugins/*/web-build.mjs` 的随包插件，静态文件进入 `out/renderer/plugin-web/<id>/`。编辑器统一是 monaco：桌面用应用自带的本地包（`apps/desktop/src/renderer/src/monaco-runtime.js`），配置 Web 从 CDN 加载（`apps/config-web/web/src/monaco-editor.tsx`），两端都通过 `ConfigWebEditorProps` 接同一批页面组件。
