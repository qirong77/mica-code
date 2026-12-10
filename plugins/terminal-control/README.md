# Terminal Control

给模型一条 `terminal-control` skill 和它背后的 `terminal_control` 工具，驱动 Mica 桌面端
内置的真实终端：node-pty 打开真实 pty 与登录 shell，窗口按需挂在应用里；模型可以读当前
屏幕、写输入、发按键 / Ctrl+C、按条件等待输出、显示 / 隐藏 / 关闭窗口。

## skill 与工具的关系

「交互式终端走它、一次性命令仍用 `run_shell`、不要用 `sleep` 轮询假装交互、不要用 osascript
驱动 Terminal.app、`idleMs` 不代表命令成功」这些纪律写在 `skill/SKILL.md` 里。正文随包内嵌、
装配时落盘到 `$MICA_HOME/terminal-control/SKILL.md` 再注册（`registerBundledSkill`），工具则
声明由这条 skill 打开（`ctx.tools.register(tool, { skill: 'terminal-control' })`）：

- **没读过 skill**：system prompt 里只有一行 skill 索引，工具定义不进请求；
- **读过之后**：`terminal_control` 从下一次迭代起出现在工具列表里，会话里一直有效。

终端属于「偶尔用、但一用就要一串约定」的能力，这么做省掉的是每一轮都携带的整份工具定义。

## 工具

`terminal_control({ action, params })`：

- 不带 `action`：返回端点目录压成的动作清单（动作名、参数、必填项、返回形状）；
- 带 `action` + `params`：执行一次操作，返回服务端结果。

服务地址与会话归属来自桌面运行时注入的 `MICA_TERMINAL_URL` / `MICA_TERMINAL_OWNER`；
纯 CLI / TUI / `mica exec` 没有这两个变量，插件在这些宿主里不会注册工具（连带也不注册 skill）。
