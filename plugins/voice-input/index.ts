import { resolveMicaHome } from '@packages/mica-config/brand.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { ensureRuntimeFiles, resolveVoicePaths, startInstall, uninstallVoiceInput } from './runtime.js';

/**
 * voice-input：输入框里的一枚麦克风，把手机 / 浏览器录下的话变成文字写进草稿。
 *
 * 识别全部发生在运行这台机器本身的本地模型上（Fun-ASR-Nano-2512，MLX 8-bit），
 * 音频不出本机、不需要 API Key。三块组成：
 * - `desktop.jsx` 的 Composer 控件：录音、把音频重采样成 16k wav 上传、把结果交给 `appendText`；
 * - `api.ts` 的 `/plugin/voice-input/api`：状态查询、触发安装，以及把音频转给本地识别服务；
 * - `runtime/`：物化到 `$MICA_HOME/voice-input` 的 Python 服务与安装脚本。
 *
 * 插件本身只做「确保脚本落盘 + 配置页的安装动作」；识别服务由 api.ts 按需拉起。
 */

export default function setup(ctx: PluginContext): void {
  const home = ctx.paths?.config ?? resolveMicaHome();
  ensureRuntimeFiles(home);
  ctx.actions?.register('install', async () => {
    const result = startInstall(home);
    return { message: result.message };
  });
  ctx.actions?.register('uninstall', async () => {
    const result = uninstallVoiceInput(home);
    if (!result.stoppedService && !result.removed) {
      return { message: '语音模型和运行环境已经不在了，无需再删。' };
    }
    return {
      message: result.stoppedService
        ? '已停掉本地语音服务，并删除本机语音模型与运行环境（$MICA_HOME/voice-input）。'
        : '已删除本机语音模型与运行环境（$MICA_HOME/voice-input）。',
    };
  });
  ctx.logger.info('voice-input:ready', { dir: resolveVoicePaths(home).voiceDir });
}
