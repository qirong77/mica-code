#!/bin/sh
# 安装 / 修复 voice-input 的本地运行环境：venv、mlx-audio-plus、Fun-ASR-Nano 权重。
# 用法：install.sh <MICA_HOME> <uv 可执行文件>
# 进度写到 $MICA_HOME/voice-input/install-state.json，日志追加到 install.log。
set -u

HOME_DIR="$1"
UV_BIN="$2"
VOICE_DIR="$HOME_DIR/voice-input"
VENV="$VOICE_DIR/venv"
MODEL="$VOICE_DIR/models/funasr-nano-2512-8bit"
STATE="$VOICE_DIR/install-state.json"
LOG="$VOICE_DIR/install.log"

mkdir -p "$VOICE_DIR"
exec >>"$LOG" 2>&1

echo "[install] start $(date) uv=$UV_BIN"

write_state() {
  # $1 status, $2 step, $3 progress, $4 error (ASCII only, optional)
  error_part=""
  if [ -n "${4:-}" ]; then
    error_part=", \"error\": \"$4\""
  fi
  printf '{"status":"%s","step":"%s","progress":%s,"pid":%s,"updatedAt":%s%s}\n' \
    "$1" "$2" "$3" "$$" "$(date +%s)000" "$error_part" >"$STATE.tmp" && mv "$STATE.tmp" "$STATE"
}

fail() {
  echo "[install] FAILED: $1"
  write_state failed "${2:-failed}" 0 "$1"
  exit 1
}

write_state running venv 0.02
if [ ! -x "$VENV/bin/python" ]; then
  "$UV_BIN" venv --python 3.12 "$VENV" || fail "uv venv failed" venv
fi

write_state running deps 0.08
# PyPI 上的 0.1.8 少了 Kaldi 前端修复（识别会截断 / 错字），装 GitHub 上带修复的版本并钉住 commit。
MLX_AUDIO_PLUS_SRC="mlx-audio-plus @ git+https://github.com/DePasqualeOrg/mlx-audio-plus@4c9ec6a8489e790b5ba8964ab1f1d63150476f9f"
if ! "$VENV/bin/python" -c 'import mlx_audio.stt.models.funasr.audio as a; assert hasattr(a, "_next_power_of_two")' >/dev/null 2>&1; then
  # 只装识别路径真正用到的依赖：mlx-audio-plus 的默认依赖会顺带拉进 torch / gradio /
  # onnxruntime / cv2 / pyarrow 等 1 GB 多用不到的东西，所以它本身用 --no-deps 单独装。
  "$UV_BIN" pip install --python "$VENV/bin/python" \
    "mlx>=0.25.2" "numpy>=1.26.4" "soundfile>=0.13.1" "transformers>=4.49.0,<5.0.0" \
    "mlx-lm>=0.18.0,<0.30.0" "tqdm>=4.67.1" "huggingface_hub>=0.27.0" \
    numba scipy || fail "pip install failed" deps
  "$UV_BIN" pip install --python "$VENV/bin/python" --no-deps "$MLX_AUDIO_PLUS_SRC" || fail "pip install failed" deps
fi

write_state running model 0.30
mkdir -p "$MODEL"
"$VENV/bin/python" "$VOICE_DIR/install_model.py" "$MODEL" "$STATE" "$$" || fail "model download failed" model

write_state ready done 1
echo "[install] done $(date)"
