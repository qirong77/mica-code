# Mica Web 会话加载性能交接

> 更新时间：2026-11-30
> 状态：**源码工作区有未提交改动；本轮性能实验未构建、未重启、未发布。线上仍是旧运行版本。**

## 1. 用户问题

公网入口 `https://mica.qirong77.com/` 经常卡在「正在加载会话…」。目标是：

1. 先显示工作台 UI、标题栏和输入区；
2. 当前会话优先于侧栏索引、插件、Git、终端和后台状态；
3. 当前会话读取失败或弱网时，保留已有内容，显示可重试状态；
4. 不因加载失败把共享工作区写成空状态；
5. 不改变公网门禁和现有会话数据。

## 2. 当前实测事实

最后一次本机检查：

- 本机 `http://127.0.0.1:8787/`：HTTP 200，TTFB 约 1ms；
- 本机 `GET /api/health`：HTTP 200，约 1ms；
- 公网未登录访问 `https://mica.qirong77.com/`：302 到登录页，TTFB 约 2.75s；
- 公网未登录访问 `/api/health`：401，约 0.77s；这不是登录后的会话加载耗时；
- 本机 UI 状态快照约 185KB：598 个 workspace 节点、491 个 drafts；
- 会话索引约 2451 条，单次响应约 724KB；
- 当前活动会话 `20261130T121102Z-48o80d` 的 `chat:restore`：首次本机约 46ms，缓存后约 1.5ms，响应约 127KB；其中归档正文很小，主要体积来自运行中事件 / snapshots；
- 更早的隔离浏览器验证已经覆盖：侧栏不返回时直达会话、502 后重试、SSE 重连保留正文、响应正文停传超时、共享状态读取失败不写空状态。

结论：问题不是单纯 JSON 文件读取慢。公网链路 + 首次共享状态 / 侧栏索引 + `chat:restore` 整包等待叠加，导致用户在正文可显示前一直看到加载占位。

## 3. 已在 HEAD / 之前落地的能力

当前 HEAD 是 `b41a6415 feat: add live session following and resilient chat loading`。已有能力包括：

- `?session=<id>` 直达目标会话；
- 侧栏索引慢时可优先读取目标会话；
- `chat:restore` 合并历史、元数据和运行态；
- 会话读取按文件签名复用，较大文件交给 Worker；
- 读取超时、错误提示和手动重试；
- SSE 重连后触发 resync；
- ChatView 缓存与历史分页；
- 静态资源 gzip / brotli 内容协商；
- `docs/session-loading-handoff.md` 原有的 114 项定向测试和隔离浏览器验收记录。

这些能力已写入源码，但运行中的桌面 Web 实例不会自动热加载，必须重新构建并重启后才会生效。

## 4. 本轮未完成的性能实验改动

以下改动目前在工作区中，**尚未完成验证**：

### 4.1 前台会话预览

涉及：

- `apps/desktop/src/host/chat-history-page.js`
  - 新增 `historyPreview()`，只取最近少量 user / assistant 文本；
- `apps/desktop/src/host/chat.js`
  - `chat:restore` 增加 `preview: true` 快路径，不做完整历史分页、配置读取和运行态 replay；
- `apps/desktop/src/server/index.js`
  - preview 读取仍要求完整工作区权限，不开放给 share cookie；
- `apps/desktop/src/renderer/src/transport.js`
  - 新增 `readSessionPreview()`，4 秒上限，并尝试使用高优先级请求；
- `apps/desktop/src/renderer/src/main.jsx`
  - 从 URL 会话或共享 workspace 的 active session 预取 preview；
- `apps/desktop/src/renderer/src/App.jsx`
  - 限制侧栏 / stats / annotations 等后台读取，让前台会话先占用连接；
- `apps/desktop/src/renderer/src/ChatView.jsx`
  - preview 到达后先显示「最近保存的消息」，完整 restore 仍继续执行。

### 4.2 重要注意

这组改动只是实验草案，不能当成已经修好：

- 还没有重新跑针对性测试；
- 还没有跑 `bun run typecheck`；
- 还没有重新构建 `out/server` / renderer；
- 还没有重启本机 Mica；
- 还没有用已登录公网浏览器验收；
- preview 与完整 restore 的切换、当前会话身份变化、运行中会话的事件重放需要补测试；
- 不能把 preview 文本当成正式历史，也不能允许它覆盖正式 restore；
- 下一轮应先审查这组改动的语法、生命周期和重复渲染，再决定保留或重做。

## 5. 当前工作区边界

工作区不是本轮独占，存在多组并行改动。`git status --short` 显示至少包括：

- 本轮会话加载相关：`host/chat-history-page.js`、`host/chat.js`、`server/index.js`、`renderer/src/transport.js`、`renderer/src/main.jsx`、`renderer/src/App.jsx`、`renderer/src/ChatView.jsx`；
- 移动端 UI / 顶栏按钮相关改动；
- 云同步、机器注册、会话来源和删除备份相关改动；
- `agent/*.md`、`packages/*`、`apps/sync/*`、`plugins/cloud-sync/*` 相关改动；
- 未跟踪文件：`apps/desktop/src/host/machine-registry.js`、`machine-registry.test.js`、`packages/mica-config/machineIdentity.test.ts`。

**不要使用** `git restore`、`git checkout`、`git stash`、`git reset --hard` 或批量清理；不要把不属于会话加载的改动回滚。继续前先查看 `session_peers`，确认是否有其他 Mica 会话正在写同一目录。

## 6. 下一次继续顺序

```bash
cd /Users/qironglin/Desktop/mica-code

git status --short
git diff --check

# 先验证性能实验自身
cd apps/desktop
npm test -- \
  src/renderer/src/ChatView.test.jsx \
  src/renderer/src/chat-resync.test.js \
  src/renderer/src/env-boot.test.js \
  src/renderer/src/ui-state.test.js \
  src/host/chat-history-page.test.js \
  src/host/chat-restore.test.js \
  src/server/static-response.test.js \
  src/server/json-response.test.js
cd ../..
bun run typecheck
```

然后补至少这些测试：

1. `historyPreview()` 只返回允许的 role、最多 4 行、过滤 compact checkpoint；
2. preview 失败时不出现假正文、不覆盖正式 restore；
3. preview 到达后完整 restore 仍会替换 preview；
4. 切换会话 / 组件卸载后，旧 preview 不得写入新会话；
5. share cookie、未登录请求不能调用 preview；
6. UI 状态慢或失败时不能把 cold-start workspace 写回覆盖真实 workspace；
7. 运行中会话的事件和 snapshots 不能因 preview 重放两次。

验证通过后，再按 `agent/build.md` 构建，单独重启本机运行实例；不要直接发布公网。最后用已登录浏览器记录：

- 导航开始 → 工作台第一帧；
- 导航开始 → preview 可见；
- 导航开始 → 正式正文可见；
- `/api/env`、`ui-state:get`、preview、正式 `chat:restore` 的 TTFB / 下载时间 / 状态码；
- SSE 是否建立、是否发生 502 / 连接拒绝。

## 7. 线上验收入口

- 公网：`https://mica.qirong77.com/`
- 本机：`http://127.0.0.1:8787/`
- 健康检查：`GET /api/health`
- 会话加载关键请求：`POST /api/invoke`，channel 为 `ui-state:get`、`chat:restore`
- 代码入口：
  - 启动：`apps/desktop/src/renderer/src/main.jsx`
  - 请求：`apps/desktop/src/renderer/src/transport.js`
  - 页面：`apps/desktop/src/renderer/src/App.jsx`、`ChatView.jsx`
  - 宿主：`apps/desktop/src/host/chat.js`、`session-reader.js`
  - HTTP：`apps/desktop/src/server/index.js`

当前明确结论：**代码已停在本地工作区，性能实验尚未上线；下一轮从“审查并测试 preview 实验”开始，不要直接假设公网已经具备 UI 优先加载。**
