#!/bin/sh
# 把同步服务装成 launchd 常驻进程。
#
# 它只做三件事：拷启动脚本、渲染 plist、重新加载单元。二进制本身留在仓库里
# ——同步逻辑还在改动期，拷一份 dist 出去会让「改了没生效」变成常态。
set -eu

LABEL="com.qirong.mica-sync"
# 脚本在 apps/sync/scripts/，仓库根在上三级：少上一级会把 apps/sync 当成根，
# 于是 start.sh 里的相对模块路径全部解析失败。
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
HERE="$ROOT/apps/sync"
INSTALL_DIR="$HOME/Library/Application Support/qirong/mica-sync"
LOG_DIR="$HOME/.mica-sync"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

if [ ! -s "$LOG_DIR/authorized-accounts" ]; then
  echo "Set a sync password first with MICA_SYNC_DATA=\"$LOG_DIR\" \"$HERE/scripts/set-password.sh\"" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR" "$LOG_DIR" "$HOME/Library/LaunchAgents"
sed -e "s#__REPO__#$ROOT#g" "$HERE/scripts/start.sh" > "$INSTALL_DIR/start.sh"
chmod +x "$INSTALL_DIR/start.sh"
sed -e "s#__INSTALL_DIR__#$INSTALL_DIR#g" -e "s#__LOG_DIR__#$LOG_DIR#g" \
  "$HERE/launchd/$LABEL.plist" > "$PLIST"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl enable "gui/$(id -u)/$LABEL"

# 等它真的开始监听：bootstrap 成功只代表 launchd 收下了任务。
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -sf -m 2 "http://127.0.0.1:${MICA_SYNC_PORT:-8788}/health" | grep -q '"auth":"password"'; then
    echo "mica-sync is up on 127.0.0.1:${MICA_SYNC_PORT:-8788}"
    exit 0
  fi
  sleep 1
done

echo "mica-sync did not become healthy; see $LOG_DIR/server.err.log" >&2
tail -20 "$LOG_DIR/server.err.log" 2>/dev/null >&2 || true
exit 1
