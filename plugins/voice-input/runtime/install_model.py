#!/usr/bin/env python3
"""下载 Fun-ASR-Nano-2512 的 MLX 8-bit 权重到本地模型目录，并把进度写进状态文件。

由 install.sh 用 venv 里的 Python 调用：
  python install_model.py <model_dir> <state_file> <installer_pid>
下载可断点续传（huggingface_hub 自己处理），中断后重新安装会接着来。
"""

import json
import os
import sys
import threading
import time

REPO_ID = "mlx-community/Fun-ASR-Nano-2512-8bit"
ALLOW_PATTERNS = ["*.json", "*.txt", "*.safetensors"]
# 8-bit 仓库的 .safetensors 约 1.55 GB，加上 tokenizer 等约 1.58 GB。
TOTAL_BYTES = 1_581_600_000


def write_state(path, state, pid, progress, error=None):
    payload = {
        "status": state,
        "step": "model",
        "progress": round(max(0.0, min(1.0, float(progress))), 4),
        "pid": pid,
        "updatedAt": int(time.time() * 1000),
    }
    if error:
        payload["error"] = error
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(tmp, path)


def dir_size(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def main():
    model_dir, state_path, pid = sys.argv[1], sys.argv[2], int(sys.argv[3])
    os.makedirs(model_dir, exist_ok=True)
    from huggingface_hub import snapshot_download

    stop = threading.Event()

    def watch():
        while not stop.is_set():
            done = dir_size(model_dir)
            write_state(state_path, "running", pid, min(0.99, 0.04 + 0.95 * done / TOTAL_BYTES))
            stop.wait(1.0)

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        snapshot_download(repo_id=REPO_ID, local_dir=model_dir, allow_patterns=ALLOW_PATTERNS)
    except Exception as error:
        stop.set()
        write_state(state_path, "failed", pid, 0, f"model download failed: {error}".replace('"', "'"))
        print(f"download failed: {error}", file=sys.stderr)
        sys.exit(1)
    finally:
        stop.set()
    write_state(state_path, "running", pid, 1.0)


if __name__ == "__main__":
    main()
