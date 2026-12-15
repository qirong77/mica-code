/**
 * 浏览器侧录音 → 16 kHz 单声道 16-bit PCM WAV 的纯函数集合。
 *
 * 识别模型吃 16 kHz 单声道波形；MediaRecorder 给的是 webm/opus（Android Chrome）
 * 或 mp4/aac（iOS Safari），所以在浏览器里先解码、重采样、编码成 WAV 再上传——
 * 桌面端就不用再装 ffmpeg 之类的转码工具了。
 */

export const TARGET_SAMPLE_RATE = 16000;
/** 一次录音的硬上限：60 秒足够说一段话，也把上传体积压在 2 MB 内。 */
export const MAX_RECORD_MS = 60_000;

/** 把 [-1, 1] 的浮点采样编码成 16-bit PCM WAV。 */
export function encodeWav(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const length = samples.length;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset, text) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, length * 2, true);
  let offset = 44;
  for (let index = 0; index < length; index += 1) {
    const raw = Number(samples[index]) || 0;
    const sample = Math.max(-1, Math.min(1, raw));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/** 二进制转 base64（分块，避免超大数组展参把调用栈打爆）。 */
export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

/** 挑一个当前浏览器支持录音的 MIME；都不支持时返回空串（交给 MediaRecorder 默认值）。 */
export function pickRecorderMime(Recorder = globalThis.MediaRecorder) {
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (Recorder.isTypeSupported(mime)) return mime;
    } catch {
      // 某个实现抛错就当它不支持，继续试下一个。
    }
  }
  return '';
}

/**
 * 把一段录制出来的音频 blob 解码、混成单声道、重采样到 16 kHz，返回 WAV 字节。
 * options 只为单元测试留出浏览器构造器的注入口。
 */
export async function blobToWav16k(blob, options = {}) {
  const AudioCtx = options.AudioContextClass || globalThis.AudioContext || globalThis.webkitAudioContext;
  const OfflineCtx =
    options.OfflineAudioContextClass || globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) throw new Error('这个浏览器不支持音频解码');
  const arrayBuffer = await blob.arrayBuffer();
  const decoder = new AudioCtx();
  let decoded;
  try {
    decoded = await decoder.decodeAudioData(arrayBuffer);
  } finally {
    try {
      await decoder.close?.();
    } catch {
      // 关不掉解码器不影响结果。
    }
  }
  if (!decoded || !(decoded.duration > 0)) throw new Error('没有录到声音');
  const length = Math.max(1, Math.round(decoded.duration * TARGET_SAMPLE_RATE));
  const offline = new OfflineCtx(1, length, TARGET_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  return encodeWav(rendered.getChannelData(0), TARGET_SAMPLE_RATE);
}
