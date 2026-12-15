#!/usr/bin/env python3
"""Mica voice-input 的本地语音识别服务（只监听回环地址）。

由 voice-input 插件按需拉起，进程常驻，模型在启动时加载一次：

  GET  /health     → {"ok": true, "ready": true, "model": "funasr-nano-2512-8bit"}
  POST /transcribe → JSON {"audio": "<base64 16k 单声道 wav>",
                           "language": "auto|zh|en|ja|ko|yue",
                           "initial_prompt": "可选领域词"}
                     → {"ok": true, "text": "...", "language": "zh",
                        "duration": 1.23, "elapsed_ms": 456}

识别后端是 Fun-ASR-Nano-2512（通义实验室，0.8B）的 MLX 8-bit 版本，
在 Apple Silicon 上走 Metal。服务只接受本机回环连接，不对外暴露。
"""

import argparse
import base64
import io
import json
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SAMPLE_RATE = 16000
MAX_BODY_BYTES = 8 * 1024 * 1024
MAX_AUDIO_SECONDS = 120
LANGUAGE_CODES = {"auto", "zh", "en", "ja", "ko", "yue"}

state = {"ready": False, "model": "", "error": None}
_model = None
# 模型生成不是线程安全的：同一时刻只跑一次转写，其余请求排队。
_model_lock = threading.Lock()
PID_FILE = ""


def _log(message):
    sys.stderr.write(f"[voice-service] {time.strftime('%H:%M:%S')} {message}\n")
    sys.stderr.flush()


def _cleanup_pid_file():
    if not PID_FILE:
        return
    try:
        with open(PID_FILE, encoding="utf-8") as handle:
            if handle.read().strip() != str(os.getpid()):
                return
        os.remove(PID_FILE)
    except OSError:
        pass


def _resample(data, orig_sr):
    """非 16 kHz 时按线性插值重采样（浏览器端已经重采样好了，这里只是兜底）。"""
    import numpy as np

    if int(orig_sr) == SAMPLE_RATE:
        return data
    target_length = max(1, int(round(len(data) * SAMPLE_RATE / orig_sr)))
    x_old = np.linspace(0.0, 1.0, num=len(data), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=target_length, endpoint=False)
    return np.interp(x_new, x_old, data).astype(np.float32)


def decode_audio(wav_bytes):
    """把上传的 WAV 解码成 16 kHz 单声道 float32 波形。"""
    import numpy as np
    import soundfile as sf

    data, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=False)
    data = np.asarray(data, dtype=np.float32)
    if data.ndim > 1:
        data = data.mean(axis=1)
    if data.size == 0:
        raise ValueError("音频为空")
    data = _resample(data, int(sr))
    return np.ascontiguousarray(data, dtype=np.float32)


def load_model(model_dir):
    global _model
    from mlx_audio.stt.models.funasr import Model

    started = time.time()
    _model = Model.from_pretrained(model_dir)
    _log(f"model loaded in {time.time() - started:.1f}s: {model_dir}")
    # 跑一次极短静音预热 Metal kernel 与量化权重，让第一条真请求不必承担编译开销。
    try:
        import numpy as np

        _model.generate(np.zeros(SAMPLE_RATE // 4, dtype=np.float32), max_tokens=1)
    except Exception as error:  # 预热失败不影响后续请求
        _log(f"warmup skipped: {error}")
    state["ready"] = True


def transcribe(wav_bytes, language="auto", initial_prompt=None):
    started = time.time()
    audio = decode_audio(wav_bytes)
    duration = len(audio) / SAMPLE_RATE
    if duration > MAX_AUDIO_SECONDS:
        raise ValueError(f"录音超过 {MAX_AUDIO_SECONDS} 秒，请分几次录")
    kwargs = {"max_tokens": min(2048, max(128, int(duration * 10) + 64))}
    if language and language != "auto":
        kwargs["language"] = language
    if initial_prompt:
        kwargs["initial_prompt"] = initial_prompt
    with _model_lock:
        result = _model.generate(audio, **kwargs)
    text = (getattr(result, "text", "") or "").strip()
    return {
        "text": text,
        "language": getattr(result, "language", None) or language,
        "duration": round(duration, 2),
        "elapsed_ms": int((time.time() - started) * 1000),
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        _log(fmt % args)

    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            code = 200 if state["ready"] else 503
            self._send(
                code,
                {
                    "ok": state["ready"],
                    "ready": state["ready"],
                    "model": state["model"],
                    "error": state["error"],
                },
            )
            return
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            self._send(404, {"ok": False, "error": "not found"})
            return
        if not state["ready"]:
            self._send(503, {"ok": False, "error": state["error"] or "model not ready"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0 or length > MAX_BODY_BYTES:
                raise ValueError("请求体为空或过大")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            audio_b64 = payload.get("audio")
            if not isinstance(audio_b64, str) or not audio_b64:
                raise ValueError("缺少 audio（base64 wav）")
            wav = base64.b64decode(audio_b64, validate=True)
            language = payload.get("language") or "auto"
            if language not in LANGUAGE_CODES:
                language = "auto"
            initial_prompt = payload.get("initial_prompt")
            if not isinstance(initial_prompt, str):
                initial_prompt = None
            result = transcribe(
                wav, language=language, initial_prompt=(initial_prompt or "").strip() or None
            )
            self._send(200, {"ok": True, **result})
        except Exception as error:
            _log(f"transcribe failed: {error}")
            self._send(400, {"ok": False, "error": str(error) or "transcribe failed"})


def watch_parent(parent_pid):
    """桌面端进程消失后跟着退出，避免留下孤儿进程占着内存。"""
    while True:
        time.sleep(5)
        try:
            os.kill(parent_pid, 0)
        except OSError:
            _log(f"parent {parent_pid} is gone, exiting")
            _cleanup_pid_file()
            os._exit(0)


def main():
    global PID_FILE
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=19388)
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--pid-file", default="")
    args = parser.parse_args()
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        parser.error("voice service only binds loopback")
    PID_FILE = args.pid_file
    if PID_FILE:
        try:
            with open(PID_FILE, "w", encoding="utf-8") as handle:
                handle.write(str(os.getpid()))
        except OSError as error:
            _log(f"cannot write pid file {PID_FILE}: {error}")
    state["model"] = os.path.basename(os.path.normpath(args.model))
    if args.parent_pid > 0:
        threading.Thread(target=watch_parent, args=(args.parent_pid,), daemon=True).start()
    try:
        load_model(args.model)
    except Exception as error:
        state["error"] = f"模型加载失败：{error}"
        _log(state["error"])
        _cleanup_pid_file()
        sys.exit(1)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    _log(f"listening on http://{args.host}:{args.port}")

    def _handle_stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _handle_stop)
    try:
        server.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        _cleanup_pid_file()
        try:
            server.server_close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
