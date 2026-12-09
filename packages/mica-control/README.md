# mica-control

受控浏览器与受控终端共用的「一个工具承载整份动作目录」实现。

两个桌面服务都把端点目录放在自己的 `/docs`（浏览器是 `/browser/docs`）里，本包负责：

- 把端点目录压成模型要读的动作清单（action、method、summary、参数、返回形状）；
- 把 `{ action, params }` 按端点声明的 path / query / body / header 摊成一次 HTTP 请求；
- 校验拼错的参数名与缺失的路径参数，并给出一次就能改对的错误信息；
- 图片动作（浏览器截图）按 `image/*` 响应转成工具结果里的图片块。

`ControlTool` 是 `MicaTool` 的子类，由官方插件 `browser-control` / `terminal-control` 实例化。
服务地址、会话归属与文档路径由插件从桌面运行时注入的环境变量读取，本包不持有具体服务。

`env.ts` 是四个环境变量的唯一出处：`MICA_BROWSER_URL` / `MICA_BROWSER_OWNER` /
`MICA_TERMINAL_URL` / `MICA_TERMINAL_OWNER`。

