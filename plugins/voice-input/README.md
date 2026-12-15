# Voice Input

输入框动作区的一枚麦克风：点一下开始说话、再点一下结束，录音由**这台机器自己**的
Fun-ASR-Nano-2512 模型转写成文字，追加进当前草稿（不覆盖已输入内容，也不自动发送）。
手机浏览器打开同一套移动布局时，这枚按钮同样在输入条上。

插件默认**停用**（清单 `defaultDisabled: true`）：随包只带约 100 KB 代码，不下载任何东西；
要用的用户在 设置 → 插件 → Voice Input 点「启用插件」，然后按提示下载本机模型即可。

## 组成

| 位置 | 作用 |
| ---- | ---- |
| `desktop.jsx` (`Composer`) | 录音控件：`getUserMedia` + `MediaRecorder` 录音，浏览器里解码重采样成 16 kHz 单声道 WAV，上传后把文字交给宿主 `appendText` |
| `audio.js` | 浏览器侧的纯函数：WAV 编码、重采样（`OfflineAudioContext`）、base64、MIME 选择 |
| `api.ts` | `/plugin/voice-input/api`：`GET /status`、`POST /install`、`POST /warm`、`POST /transcribe`；按需拉起并看住本地识别服务 |
| `index.ts` | 插件入口：物化运行脚本；配置页的「安装 / 修复语音模型」动作 |
| `runtime/service.py` | 常驻本机回环（`127.0.0.1:19388`）的识别服务：MLX 加载 Fun-ASR-Nano-2512，`GET /health`、`POST /transcribe` |
| `runtime/install.sh` / `install_model.py` | 首次安装：`uv` 建 venv → 装识别所需的最小依赖 + `mlx-audio-plus --no-deps` → 下载权重（可续传，进度写状态文件） |
| `runtimeSources.ts` | 由 `scripts/generate-voice-input-sources.mjs` 从 `runtime/**` 生成并内嵌，保证单二进制里也能物化脚本 |

## 运行环境（`$MICA_HOME/voice-input/`）

```
venv/                               uv 建的 Python 3.12 环境（约 610 MB，只装识别路径用到的依赖）
models/funasr-nano-2512-8bit/       Fun-ASR-Nano-2512 的 MLX 8-bit 权重（约 1.5 GB）
service.py / install.sh / install_model.py
install-state.json                  安装进度与结果
install.log / service.log           安装日志与识别服务日志
service.pid                         常驻识别服务的 pid（卸载时据此停进程）
```

依赖是**精简过的**：`mlx-audio-plus` 的默认依赖会顺带拉进 torch / gradio / onnxruntime /
cv2 / pyarrow 等 1 GB 多用不到的东西，安装脚本只装 `mlx` / `numpy` / `soundfile` /
`transformers` / `mlx-lm` / `tqdm` / `huggingface_hub` / `numba` / `scipy`，再以
`--no-deps` 装 `mlx-audio-plus` 本身（GitHub 上带 Kaldi 前端修复的 commit）。整套资产约 2.1 GB。

权重与 venv 是单机运行时资产，不进仓库。安装是**异步**的：配置页动作或输入框里的
「下载模型」只负责启动后台下载，进度看 `install-state.json` / `/status`。

配置页的「卸载语音模型」动作会先停掉常驻识别服务（按 `service.pid`），再删掉整个
`$MICA_HOME/voice-input/`；需要时再点下载会重新装一份。

## 模型与准确率

- 识别后端是通义实验室开源的 **Fun-ASR-Nano-2512**（0.8B，MLX 8-bit 量化），在 Apple Silicon
  上走 Metal；官方评测里中文 / 方言 / 口音与远场噪声明显好于 Whisper-large-v3 与 Paraformer。
- 插件设置里的「识别语言」默认 `auto`（中 / 英 / 日），说中文建议直接选 `中文`；
  「领域词汇提示」把项目名、人名、术语写进去能减少同音字（模型作为上下文读取）。
- 一次录音上限 60 秒（`audio.js` 的 `MAX_RECORD_MS`），超过会自动结束并转写。
- 音频只在本机回环上传递，不出这台电脑；不调用任何云端 API。

## 手机上用麦克风的前提：HTTPS

浏览器只允许**安全上下文**（HTTPS 或 `localhost`）的页面调用 `navigator.mediaDevices.getUserMedia`。
局域网直连的 `http://<电脑IP>:8787` 是普通 HTTP，在手机浏览器里会被直接拒绝（控件会给出
「网页录音需要 HTTPS」的提示）。可行做法：

- 手机通过 HTTPS 访问本机运行时（反向代理 / 隧道，例如 Cloudflare Tunnel、Tailscale Serve，
  或 `mkcert` 自签并在手机上信任根证书）；
- 没有 HTTPS 时，手机输入法自带的麦克风听写仍可直接往输入框里写字，不需要本插件。

## 接口

```
GET  /plugin/voice-input/api/status      → { installed, install, service, model, modelRepo }
POST /plugin/voice-input/api/install     → { started, message }（后台开始下载，立刻返回）
POST /plugin/voice-input/api/warm        → { warming: true }（预拉识别服务，不等模型加载完）
POST /plugin/voice-input/api/transcribe  → body { audio: base64(16k 单声道 wav), language?, initialPrompt? }
                                            → { text, language, duration, elapsedMs }
```

根路径 `GET /plugin/voice-input/api` 返回接口文档（与其它插件的机读接口同一份约定）。

## 常见问题

- **`not_installed` / 点了没反应**：还没下载模型，点麦克风后按提示「下载模型」，或到
  设置 → 插件 → Voice Input 点「安装 / 修复语音模型」。
- **安装很慢 / 卡住**：看 `$MICA_HOME/voice-input/install.log`；失败后再点一次会续传。
  需要本机有 `uv`（`curl -LsSf https://astral.sh/uv/install.sh | sh`），也可以用
  `MICA_VOICE_UV` 指定 `uv` 的路径。
- **识别服务起不来**：看 `$MICA_HOME/voice-input/service.log`；首次请求要等模型加载几秒，
  `/warm` 就是在开始录音时预热的。
- **改了 `runtime/**`**：跑 `bun run scripts/generate-voice-input-sources.mjs` 重新生成
  `runtimeSources.ts`（`runtime.test.ts` 会检查两边一致）。
