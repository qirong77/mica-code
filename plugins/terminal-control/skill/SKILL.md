---
name: terminal-control
description: 读写 Mica 桌面端内置的真实终端（node-pty + 登录 shell）：读屏幕、写输入、发按键 / Ctrl+C、等特定输出、开关窗口。
when_to_use: Use when a command needs a real interactive terminal in this session — 起 TUI / REPL / vim / top、ssh 登录、需要保持状态的 shell、要按 Ctrl+C 或发按键、要读屏幕当前内容。一次性命令仍用 run_shell，不要用它代替。
argument_hint: [要跑的交互式命令或要读的终端]
---

# terminal-control

`terminal_control` 驱动的是 **Mica 自己托管的真实终端**：node-pty 打开真实 pty 与登录
shell，和 Terminal.app / VS Code 底层相同；终端挂在当前会话名下，窗口默认隐藏。

> 本 skill 是这条工具的唯一入口说明：**加载它之后 `terminal_control` 才出现在工具列表里**
> （会话里加载过一次就一直有）。

## 分工：它和 run_shell 不是一回事

| 场景 | 用哪个 |
| --- | --- |
| 一次性命令、拿输出就完（`ls`、`git status`、构建、测试） | `run_shell`，更快、输出更直接 |
| TUI / REPL / `vim` / `top`、ssh 登录、要保持会话状态的 shell | `terminal_control` |
| 需要发按键、Ctrl+C、按条件等输出、读屏幕当前内容 | `terminal_control` |

不要用 `run_shell` 里反复 `sleep` / 轮询来模拟交互终端，也不要用 osascript / AppleScript
驱动 Terminal.app。

## 第一步：先读动作清单

不带 `action` 调用一次 `terminal_control`，它会返回动作清单（每个动作的 `params`）和一段
guide。**动作名与参数名以清单为准，不要猜。** 推荐流程：

```text
terminal_control()                                            → 清单 + guide
terminal_control({ action: "createSession" })                  → 拿 sessionId
terminal_control({ action: "waitFor", params: { sessionId, idleMs: 800 } })
terminal_control({ action: "getSession", params: { sessionId } })   // 确认已出提示符
terminal_control({ action: "writeInput", params: { sessionId, input: "..." } })
terminal_control({ action: "waitFor", params: { sessionId, regex: "..." } })
```

## 纪律

- 不要用 shell / curl 直接请求 `/remote/terminal` 接口绕过工具：归属、会话隔离与结果格式
  都由工具统一处理。
- `waitFor` 的 `idleMs` 只表示「这段时间没有新输出」，**不代表命令结束或成功**——失败、
  等待输入、静默运行都可能 idle。要判断命令成败，按 guide 里的唯一标记做法：把命令的
  真实退出码打出来（`pwd; mica_rc=$?; printf "\nMICA_RC_%s_END\n" "$mica_rc"`），再用
  `waitFor({ regex: "MICA_RC_[0-9]+_END" })`；每次用不同的标记，避免命中旧输出。
- 刚创建的终端可能还在启动 shell：先读屏确认就绪，别急着写输入。
- 屏幕文本已经过 ANSI 解析，TUI 的重绘、清屏、光标都按终端语义落定，不需要自己剥转义。
- 用完自己 `closeSession`；没有归属的终端会被立刻回收，空闲的活会话默认 30 分钟后回收。
