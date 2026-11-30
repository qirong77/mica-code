#!/bin/sh
# 同步服务的 launchd 启动脚本。
#
# bun 装在 nvm 版本目录下，路径会随 node 版本变；这里在运行时解析，plist 里就
# 不必钉死某个版本号。仓库位置也只在启动时决定一次，之后由 launchd 保持进程。
set -eu

# 安装时由 install.sh 写死成仓库的绝对路径：脚本会被拷到 Application Support，
# 从那里按相对层级反推仓库位置必然是错的（第一版就是这么挂的）。
REPO="__REPO__"
DATA="${MICA_SYNC_DATA:-$HOME/.mica-sync}"
umask 077
mkdir -p "$DATA"

BUN="$(command -v bun || true)"
if [ -z "$BUN" ]; then
  for candidate in "$HOME/.bun/bin/bun" "$HOME"/.nvm/versions/node/*/bin/bun; do
    if [ -x "$candidate" ]; then BUN="$candidate"; break; fi
  done
fi
if [ -z "$BUN" ]; then
  echo "bun not found; cannot start mica-sync" >&2
  exit 1
fi

export MICA_SYNC_PORT="${MICA_SYNC_PORT:-8788}"
export MICA_SYNC_DATA="$DATA"
export PATH="$(dirname "$BUN"):$PATH"
cd "$REPO"
exec "$BUN" run apps/sync/server/src/main.ts
