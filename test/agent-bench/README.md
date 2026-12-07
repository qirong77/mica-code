# Agent Bench

两个轻量的本地 Terminal-Bench 风格任务，用来验证真实 Mica Agent 的工具调用、文件修改、验证习惯和会话恢复能力。

这里不启动 Docker 或 Apple Container。任务依赖只有本机的 `bash`、`python3`、`jq`、`sqlite3` 和已构建的 `mica`。

## 任务

- `fix-permissions`：排查并修复不可执行脚本。
- `organization-json-generator`：把三份 CSV 转换成带完整统计的 `organization.json`。

两个任务的初始文件、提示词、参考解与验证器分别位于 `tasks/<name>/`。验证结果写入任务工作目录的外部日志，不依赖 pytest、uv 或第三方 Python 包。

## 运行

先构建并安装最新 CLI：

```bash
bun run build
```

再运行指定任务或全部任务：

```bash
./test/agent-bench/run-local.sh fix-permissions
./test/agent-bench/run-local.sh organization-json-generator
./test/agent-bench/run-local.sh all
```

每次运行都会：

1. 新建一次性任务目录和 `MICA_HOME`。
2. 从本机 `~/.mica/settings.sqlite3` 备份 provider 配置，不复制会话、图片、插件数据或缓存。
3. 执行真实 `mica exec --json`，记录 JSONL、stderr、耗时和会话 ID。
4. 用任务自己的验证器判断 PASS / FAIL。
5. 删除临时任务目录与会话数据库；JSONL 和摘要保留在忽略提交的 `.artifacts/` 中。

默认模型是 `us-codexgo/gpt-6.2-sol`、档位 `high`。可通过环境变量覆盖：

```bash
MICA_BENCH_MODEL=deepseek/deepseek-flash \
MICA_BENCH_VARIANT=max \
MICA_BENCH_TIMEOUT_SEC=900 \
./test/agent-bench/run-local.sh all
```

只验证题目和验证器本身（不调用模型）：

```bash
./test/agent-bench/run-local.sh all --oracle
```

## 会话恢复回归

会话恢复场景单独运行：

```bash
./test/agent-bench/run-session-regressions.py
```

覆盖两条真实用户路径：

1. 完成一轮 → `--tool-results-only` 快速压缩 → 同一会话继续；
2. 在长工具调用中 SIGINT → 快速压缩 → 换模型继续，且校验不会回放被中断的命令。

默认第二条路径从 `us-codexgo/gpt-6.2-sol` 切换到 `deepseek/deepseek-flash`。可用 `MICA_BENCH_SECOND_MODEL` 覆盖。

## 证据与清理

- 运行证据：`test/agent-bench/.artifacts/<run-id>/`
- 任务目录：系统临时目录下的 `mica-agent-bench-*`
- 测试会话：随一次性 `MICA_HOME` 一起删除

runner 不复制或输出 API key。若需要保留失败现场，设置 `MICA_BENCH_KEEP_TEMP=1`，脚本会打印临时路径。

