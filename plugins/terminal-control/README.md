# Terminal Control

给模型一个 `terminal_control` 工具，驱动 Mica 桌面端内置的真实终端：node-pty 打开
真实 pty 与登录 shell，窗口按需挂在应用里；模型可以读当前屏幕、写输入、发按键 / Ctrl+C、
按条件等待输出、显示 / 隐藏 / 关闭窗口。

## 工具

`terminal_control({ action, params })`：

- 不带 `action`：返回端点目录压成的动作清单（动作名、参数、必填项、返回形状）；
- 带 `action` + `params`：执行一次操作，返回服务端结果。

服务地址与会话归属来自桌面运行时注入的 `MICA_TERMINAL_URL` / `MICA_TERMINAL_OWNER`；
纯 CLI / TUI / `mica exec` 没有这两个变量，插件在这些宿主里不会注册工具。

插件的系统提示词会说明：交互式终端（TUI、REPL、SSH 登录、保持会话状态的命令）
优先走 `terminal_control`；一次性命令仍用 `run_shell`，不要用 `sleep` / 轮询模拟交互，
也不要用 osascript 驱动 Terminal.app。

