import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@mica-config-ui/web';
import { LoaderCircle, Mic, Square, X } from 'lucide-react';
import { MAX_RECORD_MS, blobToWav16k, bytesToBase64, pickRecorderMime } from './audio.js';

const API_BASE = '/plugin/voice-input/api';
const HINT_TIMEOUT_MS = 7000;

async function requestJson(path, init = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'same-origin',
    ...init,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.ok !== true) {
    const message =
      typeof payload?.error === 'string' && payload.error
        ? payload.error
        : `请求失败（${response.status}）`;
    const error = new Error(message);
    error.code = typeof payload?.code === 'string' ? payload.code : '';
    error.status = response.status;
    throw error;
  }
  return payload.data;
}

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function installStepLabel(install) {
  const step = install?.step || '';
  if (step === 'venv') return '准备运行环境';
  if (step === 'deps') return '安装识别依赖';
  if (step === 'model') {
    const percent = Math.round(Math.max(0, Math.min(1, Number(install?.progress) || 0)) * 100);
    return `下载模型 ${percent}%`;
  }
  if (step === 'done') return '已完成';
  return '准备中';
}

/** 浮在输入条上方的提示气泡。工具栏会裁剪溢出内容，所以挂到 body 上按按钮位置定位。 */
function VoiceBubble({ anchorRef, onClose, children }) {
  const [position, setPosition] = useState(null);
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(272, window.innerWidth - 16);
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
      const bottom = Math.max(8, window.innerHeight - rect.top + 6);
      setPosition({ left, bottom, width });
    };
    place();
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
    };
  }, [anchorRef]);
  if (!position) return null;
  return createPortal(
    <div
      role="dialog"
      aria-label="语音输入"
      className="rounded-xl border border-line bg-panel p-2.5 text-xs leading-relaxed text-fg shadow-xl"
      style={{
        position: 'fixed',
        left: position.left,
        bottom: position.bottom,
        width: position.width,
        zIndex: 1000,
      }}
    >
      <button
        type="button"
        aria-label="关闭提示"
        title="关闭"
        onClick={onClose}
        className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded text-fg-muted hover:bg-panel-hi hover:text-fg"
      >
        <X size={12} />
      </button>
      <div className="pr-5">{children}</div>
    </div>,
    document.body
  );
}

/**
 * 输入框动作区的麦克风控件。
 *
 * 第一次点击（模型未安装时）给出下载入口；装好之后点一下开始录音、再点一下结束并
 * 转写，结果由宿主 `appendText` 追加进当前草稿（不覆盖、不发送）。
 */
export function Composer({ appendText, onOpenSettings }) {
  const [status, setStatus] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | recording | transcribing
  const [elapsed, setElapsed] = useState(0);
  const [hint, setHint] = useState('');
  const [showPanel, setShowPanel] = useState(false);
  const [busyInstall, setBusyInstall] = useState(false);

  const anchorRef = useRef(null);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const abortRef = useRef(null);
  const cancelledRef = useRef(false);
  const finishRef = useRef(null);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await requestJson('/status');
      setStatus(next);
      return next;
    } catch (error) {
      setStatus((current) => current ?? { error: error?.message || String(error) });
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const installRunning = status?.install?.status === 'running';

  useEffect(() => {
    if (!installRunning) return undefined;
    const timer = setInterval(() => {
      void refreshStatus();
    }, 1500);
    return () => clearInterval(timer);
  }, [installRunning, refreshStatus]);

  useEffect(() => {
    if (!hint) return undefined;
    const timer = setTimeout(() => setHint(''), HINT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [hint]);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const cleanupStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (!stream) return;
    try {
      stream.getTracks().forEach((track) => track.stop());
    } catch {
      // 轨道已经停了就算了。
    }
  }, []);

  const finishRecording = useCallback(async () => {
    stopTimer();
    const chunks = chunksRef.current;
    chunksRef.current = [];
    recorderRef.current = null;
    cleanupStream();
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setPhase('idle');
      setElapsed(0);
      return;
    }
    const blob = new Blob(chunks, { type: chunks[0]?.type || '' });
    if (!blob.size) {
      setPhase('idle');
      setElapsed(0);
      setHint('没有录到声音');
      return;
    }
    setPhase('transcribing');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const wav = await blobToWav16k(blob);
      const audio = bytesToBase64(wav);
      const result = await requestJson('/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ audio }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const text = String(result?.text || '').trim();
      if (text) {
        appendText?.(text);
        setHint('');
      } else {
        setHint('没听清，再试一次');
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) return;
      setHint(error?.message || '语音识别失败，请再试一次');
      if (error?.code === 'not_installed' || error?.code === 'runtime_missing') {
        setShowPanel(true);
        void refreshStatus();
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) {
        setPhase('idle');
        setElapsed(0);
      }
    }
  }, [appendText, cleanupStream, refreshStatus, stopTimer]);

  finishRef.current = finishRecording;

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      /* 已经停了 */
    }
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    stopTimer();
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      cancelledRef.current = false;
      setPhase('idle');
      setElapsed(0);
      return;
    }
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        /* 已经停了 */
      }
    } else {
      cleanupStream();
      setPhase('idle');
      setElapsed(0);
    }
  }, [cleanupStream, stopTimer]);

  useEffect(
    () => () => {
      stopTimer();
      cancelledRef.current = true;
      abortRef.current?.abort();
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          /* 已经停了 */
        }
      }
      cleanupStream();
    },
    [cleanupStream, stopTimer]
  );

  const beginRecording = useCallback(async () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setHint('网页录音需要 HTTPS：请用 https:// 地址打开（或直接用手机输入法自带的语音听写）。');
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      setHint('这个浏览器不支持录音');
      return;
    }
    setHint('');
    // 先让桌面端把语音服务拉起来：模型加载和用户说话并行，录完基本就绪。
    void requestJson('/warm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).catch(() => {});
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
        setHint('麦克风权限被拒绝：在浏览器的站点设置里允许麦克风后再点一次。');
      } else if (error?.name === 'NotFoundError') {
        setHint('没有找到可用的麦克风');
      } else {
        setHint(`打不开麦克风：${error?.message || error}`);
      }
      return;
    }
    const mime = pickRecorderMime();
    let recorder;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch (error) {
        stream.getTracks().forEach((track) => track.stop());
        setHint(`这个浏览器不支持录音：${error?.message || error}`);
        return;
      }
    }
    streamRef.current = stream;
    recorderRef.current = recorder;
    chunksRef.current = [];
    cancelledRef.current = false;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onerror = (event) => {
      setHint(`录音出错：${event?.error?.message || '未知错误'}`);
    };
    recorder.onstop = () => {
      void finishRef.current?.();
    };
    try {
      recorder.start();
    } catch (error) {
      cleanupStream();
      recorderRef.current = null;
      setHint(`开始录音失败：${error?.message || error}`);
      return;
    }
    setPhase('recording');
    setElapsed(0);
    const startedAt = Date.now();
    stopTimer();
    timerRef.current = setInterval(() => {
      const ms = Date.now() - startedAt;
      setElapsed(ms);
      if (ms >= MAX_RECORD_MS) stopRecording();
    }, 200);
  }, [cleanupStream, stopRecording, stopTimer]);

  const startInstall = useCallback(async () => {
    setBusyInstall(true);
    try {
      await requestJson('/install', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await refreshStatus();
    } catch (error) {
      setHint(error?.message || '开始下载失败');
    } finally {
      setBusyInstall(false);
    }
  }, [refreshStatus]);

  const installed = status?.installed === true;
  const showInstallPanel = (showPanel || installRunning) && !installed;
  const recording = phase === 'recording';
  const transcribing = phase === 'transcribing';
  const bubbleVisible = showInstallPanel || Boolean(hint);

  const title = recording
    ? `点击结束录音（${formatElapsed(elapsed)}）`
    : transcribing
      ? '正在转成文字…'
      : installed
        ? '语音输入：点一下开始说话'
        : '语音输入（本地模型还没下载）';

  const onPrimaryClick = () => {
    if (recording) {
      stopRecording();
      return;
    }
    if (transcribing) return;
    if (!installed) {
      setShowPanel(true);
      void refreshStatus();
      return;
    }
    void beginRecording();
  };

  return (
    <div className="relative flex min-w-0 items-center">
      <Button
        ref={anchorRef}
        variant="ghost"
        title={title}
        aria-label={title}
        aria-pressed={recording}
        disabled={transcribing}
        onClick={onPrimaryClick}
        style={recording ? { color: 'var(--color-danger)' } : undefined}
      >
        {recording ? (
          <Square size={12} fill="currentColor" />
        ) : transcribing ? (
          <LoaderCircle size={13} className="animate-spin" />
        ) : (
          <Mic size={13} />
        )}
        {recording ? <span>{formatElapsed(elapsed)}</span> : null}
      </Button>
      {(recording || transcribing) && (
        <Button variant="ghost" title="取消语音输入" aria-label="取消语音输入" onClick={cancel}>
          <X size={12} />
        </Button>
      )}
      {bubbleVisible && (
        <VoiceBubble
          anchorRef={anchorRef}
          onClose={() => {
            setShowPanel(false);
            setHint('');
          }}
        >
          {showInstallPanel && !installed ? (
            <div>
              <div className="font-medium text-fg">本地语音模型</div>
              <p className="mt-1 text-fg-muted">
                Fun-ASR-Nano-2512（约 1.5 GB）还没下载。识别只在本机跑，录音不出这台电脑。
              </p>
              {status?.install?.status === 'running' ? (
                <div className="mt-2">
                  <div className="flex items-center justify-between text-fg-soft">
                    <span>{installStepLabel(status.install)}</span>
                  </div>
                  <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-panel-hi">
                    <div
                      className="h-full rounded-full bg-accent"
                      style={{
                        width: `${Math.round(Math.max(0.02, Math.min(1, Number(status.install.progress) || 0)) * 100)}%`,
                      }}
                    />
                  </div>
                  <p className="mt-1 text-fg-muted">可以先关掉，下好后麦克风就能用。</p>
                </div>
              ) : (
                <>
                  {status?.install?.status === 'failed' && status.install.error ? (
                    <p className="mt-1 text-danger">{status.install.error}</p>
                  ) : null}
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      variant="accent"
                      size="compact"
                      loading={busyInstall}
                      onClick={() => void startInstall()}
                    >
                      {status?.install?.status === 'failed' ? '重试下载' : '下载模型'}
                    </Button>
                    <Button variant="ghost" size="compact" onClick={() => setShowPanel(false)}>
                      以后再说
                    </Button>
                  </div>
                  {typeof onOpenSettings === 'function' ? (
                    <button
                      type="button"
                      className="mt-1.5 text-fg-muted underline-offset-2 hover:text-fg hover:underline"
                      onClick={() => onOpenSettings()}
                    >
                      打开语音输入设置（识别语言 / 领域词汇）
                    </button>
                  ) : null}
                </>
              )}
            </div>
          ) : (
            <div>{hint}</div>
          )}
        </VoiceBubble>
      )}
    </div>
  );
}

export default Composer;
