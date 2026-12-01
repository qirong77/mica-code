#!/usr/bin/env bash
# 云同步的端到端验证：两个隔离的 MICA_HOME = 两台电脑，中间一个真的同步服务。
#
# 跑的是产品代码（plugins/cloud-sync/launcher.js），不是测试替身；会话用真实文件
# 复制进去，所以「会话里的图片引用、大文件、机器来源」都在真实形态下被验证。
#
#   scripts/verify-cloud-sync.sh [真实会话目录]
#
# 服务端默认跑仓库里的 TypeScript 参考实现。生产服务端是 Go 实现
# （qirong-application/apps/mica-cloud-server/fe），用同一条脚本验证它：
#
#   MICA_SYNC_SERVER_BIN=/path/to/mica-cloud-server-be scripts/verify-cloud-sync.sh
#
# 默认使用生成的会话。结束时打印每条断言的结果，任一失败返回非零。
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SESSIONS_DIR="${1:-}"
WORK="$(mktemp -d /tmp/mica-cloudsync.XXXXXX)"
PORT="${MICA_SYNC_TEST_PORT:-8799}"
BASE="http://127.0.0.1:${PORT}"
PASSPHRASE="verify-passphrase-2026"


HOME_A="${WORK}/machine-a"
HOME_B="${WORK}/machine-b"
SERVER_DATA="${WORK}/server"
PASS=0
FAIL=0

cleanup() {
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null
    wait "${SERVER_PID}" 2>/dev/null
  fi
  if [[ "${MICA_VERIFY_KEEP:-0}" == "1" ]]; then
    printf '\n现场保留在 %s\n' "${WORK}"
    return
  fi
  rm -rf "${WORK}"
}
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  \033[31m✗\033[0m %s\n' "$1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
head_line() { printf '\n\033[1m%s\033[0m\n' "$1"; }

verify_home() {
  printf '%s' "${PASSPHRASE}" | MICA_HOME="$1" MICA_VERIFY_SERVER="${BASE}" bun run "${REPO_ROOT}/scripts/verify-cloud-sync.ts" "$2"
}

sync_home() { verify_home "$1" sync; }

head_line "启动同步服务（${BASE}）"
mkdir -p "${SERVER_DATA}" "${HOME_A}/sessions" "${HOME_B}/sessions"
printf '%s' "${PASSPHRASE}" | MICA_SYNC_DATA="${SERVER_DATA}" "${REPO_ROOT}/apps/sync/scripts/set-password.sh" || exit 1
if [[ -n "${MICA_SYNC_SERVER_BIN:-}" ]]; then
  # 二进制实现：同一份准入文件、同一个端口、同一套断言。
  MICA_SYNC_DATA="${SERVER_DATA}" MICA_SYNC_PORT="${PORT}" \
    "${MICA_SYNC_SERVER_BIN}" >"${WORK}/server.log" 2>&1 &
else
  MICA_SYNC_DATA="${SERVER_DATA}" MICA_SYNC_PORT="${PORT}" \
    bun run "${REPO_ROOT}/apps/sync/server/src/main.ts" >"${WORK}/server.log" 2>&1 &
fi
SERVER_PID=$!
for _ in $(seq 1 50); do
  if curl -fsS "${BASE}/health" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
check "服务端就绪" "curl -fsS '${BASE}/health' | grep -q '\"ok\":true'"

head_line "准备机器 A 的真实会话"
COPIED=0
if [[ -d "${SESSIONS_DIR}" ]]; then
  # 取最小的几份真实会话：验证的是形态与字节一致性，不必拖一整条 45MB 的会话进来。
  while IFS= read -r file; do
    [[ -z "${file}" ]] && continue
    cp "${file}" "${HOME_A}/sessions/" 2>/dev/null && COPIED=$((COPIED + 1))
  done < <(find "${SESSIONS_DIR}" -maxdepth 1 -name '*.json' ! -name 'session-index.json' -size -400k -print 2>/dev/null | head -3)
fi
if [[ "${COPIED}" -eq 0 ]]; then
  printf '%s\n' '{"id":"verify-small","title":"测试会话","turnState":"completed"}' > "${HOME_A}/sessions/verify-small.json"
fi
# 再补一份跨过客户端 Range 阈值的会话，确保大文件真的走完整链路。
bun -e '
const fs = require("node:fs");
const path = require("node:path");
const home = process.argv[1];
const messages = Array.from({ length: 12000 }, (_, i) => ({ role: "user", content: `verify-line-${i}` }));
const session = { version: 1, id: "verify-big", title: "大文件验证", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", cwd: "/tmp", turnState: "completed", originMachineId: "11111111-2222-4333-8444-555555555555", snapshot: { messageFormat: "pi-ai-v1", providerId: "test", protocol: "openai_chat_completions", model: "m", effort: "none", role: "default", messages, conversationMessages: messages, usageHistory: [] } };
fs.writeFileSync(path.join(home, "sessions", "verify-big.json"), JSON.stringify(session));
' "${HOME_A}"
printf 'img-bytes-for-verify' > "${HOME_A}/images.tmp" 2>/dev/null
mkdir -p "${HOME_A}/images" && mv "${HOME_A}/images.tmp" "${HOME_A}/images/verify-image.png"
mkdir -p "${HOME_A}/plugin-settings"
# 用插件配置当「不该泄露的敏感值」的探针：config.json 会被 mica-config 规范化重写，
# 拿它当金丝雀会验错对象。
echo '{"engine":"searxng","apiKey":"sk-verify-canary-value"}' > "${HOME_A}/plugin-settings/web-search.json"
echo "  复制到 A 的真实会话: ${COPIED} 份 + 1 份构造的大会话"

check "A 的会话文件数 >= 2" "[[ \$(find '${HOME_A}/sessions' -name '*.json' | wc -l) -ge 2 ]]"

head_line "A 首次同步（上传）"
OUT_A1="$(sync_home "${HOME_A}")"
echo "${OUT_A1}" | tail -12 | sed 's/^/    /'
check "A 第一次同步成功" "echo \"\${OUT_A1}\" | grep -q '\"outcome\": \"ok\"'"
UPLOADED="$(echo "${OUT_A1}" | bun -e 'let s="";for await (const c of Bun.stdin.stream())s+=new TextDecoder().decode(c);process.stdout.write(String(JSON.parse(s).report.uploaded))')"
check "A 上传了至少 3 份文档（实际 ${UPLOADED}）" "[[ ${UPLOADED:-0} -ge 3 ]]"

head_line "B 首次同步"
OUT_B1="$(sync_home "${HOME_B}")"
echo "${OUT_B1}" | tail -12 | sed 's/^/    /'
DOWNLOADED="$(echo "${OUT_B1}" | bun -e 'let s="";for await (const c of Bun.stdin.stream())s+=new TextDecoder().decode(c);process.stdout.write(String(JSON.parse(s).report.downloaded))')"
# Both fresh runtimes may already have an identical generated config.json.
EXPECTED_NEW=$(find "${HOME_A}/sessions" -maxdepth 1 -name '*.json' | wc -l | tr -d ' ')
check "B 下载了新会话、图片和插件配置（实际 ${DOWNLOADED:-0}）" "[[ ${DOWNLOADED:-0} -ge $((EXPECTED_NEW + 2)) && ${DOWNLOADED:-0} -le ${UPLOADED} ]]"

head_line "配置以最新的为准：两边再对齐一次"
# B 启动时会生成自己的 config.json（时间更新），按「最新为准」它会赢并回传给 A；
# 所以比对必须放在 A 再同步一次之后。
sync_home "${HOME_A}" >/dev/null

head_line "逐字节比对两台机器"
for file in "${HOME_A}"/sessions/*.json; do
  name="$(basename "${file}")"
  check "会话 ${name} 完全一致" "cmp -s '${file}' '${HOME_B}/sessions/${name}'"
done
check "图片一致" "cmp -s '${HOME_A}/images/verify-image.png' '${HOME_B}/images/verify-image.png'"
check "配置一致" "cmp -s '${HOME_A}/config.json' '${HOME_B}/config.json'"
check "插件配置一致" "cmp -s '${HOME_A}/plugin-settings/web-search.json' '${HOME_B}/plugin-settings/web-search.json'"

head_line "不该同步的东西"
# 每台机器都该有自己的 machine.json；关键是两台机器的 id 不同，且谁也没把对方的带过来。
ID_A="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).id)' "${HOME_A}/machine.json")"
ID_B="$(bun -e 'const fs=require("node:fs");try{console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).id)}catch{console.log("none")}' "${HOME_B}/machine.json")"
check "B 也有自己的机器身份" "[[ -f '${HOME_B}/machine.json' ]]"
check "两台机器的 id 不同（实际 ${ID_A:0:8} vs ${ID_B:0:8}）" "[[ '${ID_A}' != '${ID_B}' && '${ID_B}' != 'none' ]]"
check "B 的同步状态记的是自己的机器 id" "verify_home '${HOME_B}' status | grep -q '\"id\": \"${ID_B}\"'"
check "服务端没有机器身份这份文档" "! ls '${SERVER_DATA}'/accounts/*/documents/*.json | xargs grep -l '\"key\": \"machine.json\"' 2>/dev/null | grep -q ."
check "口令没被同步到别的机器" "! grep -rq '${PASSPHRASE}' '${HOME_B}' --include='*.json' 2>/dev/null"
check "服务端落盘里没有明文 API key" "! grep -rq 'sk-verify-canary-value' '${SERVER_DATA}'"

head_line "机器来源字段"
WITH_ORIGIN="$(grep -l '"originMachineId"' "${HOME_B}"/sessions/*.json 2>/dev/null | wc -l | tr -d ' ')"
TOTAL="$(find "${HOME_B}/sessions" -name '*.json' | wc -l | tr -d ' ')"
printf '  带 originMachineId 的会话：%s / %s（旧会话要等下一次保存才补上，同步层不替它猜）\n' "${WITH_ORIGIN}" "${TOTAL}"
if [[ -f "${HOME_A}/sessions/verify-big.json" ]]; then
  check "构造的大会话保留其 originMachineId" "grep -q '11111111-2222-4333-8444-555555555555' '${HOME_B}/sessions/verify-big.json'"
fi

head_line "B 改一份会话 → A 拉到"
TARGET="$(find "${HOME_B}/sessions" -name '*.json' ! -name 'verify-big.json' | head -1)"
if [[ -n "${TARGET}" ]]; then
  NAME="$(basename "${TARGET}")"
  bun -e '
const fs=require("node:fs");
const file=process.argv[1];
const data=JSON.parse(fs.readFileSync(file,"utf8"));
data.title="来自 B 的修改";
data.updatedAt=new Date(Date.now()+60000).toISOString();
fs.writeFileSync(file, JSON.stringify(data));
' "${TARGET}"
  OUT_B2="$(sync_home "${HOME_B}")"
  check "B 上传了这次修改" "echo \"\${OUT_B2}\" | grep -q '\"uploaded\": 1'"
  OUT_A2="$(sync_home "${HOME_A}")"
  check "A 下载到了这次修改" "echo \"\${OUT_A2}\" | grep -q '\"downloaded\": [1-9]'"
  check "A 的内容与 B 一致" "cmp -s '${HOME_A}/sessions/${NAME}' '${HOME_B}/sessions/${NAME}'"
  check "A 看到的是 B 写的新标题" "grep -q '来自 B 的修改' '${HOME_A}/sessions/${NAME}'"
fi

head_line "B 新建会话 → A 拉到"
bun -e '
const fs=require("node:fs");const path=require("node:path");
const home=process.argv[1];
const s={version:1,id:"verify-from-b",title:"B 新建的会话",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),cwd:"/tmp",turnState:"completed",originMachineId:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",snapshot:{messageFormat:"pi-ai-v1",providerId:"test",protocol:"openai_chat_completions",model:"m",effort:"none",role:"default",messages:[],conversationMessages:[{role:"user",content:"B 写的"}],usageHistory:[]}};
fs.writeFileSync(path.join(home,"sessions","verify-from-b.json"), JSON.stringify(s));
' "${HOME_B}"
sync_home "${HOME_B}" >/dev/null
OUT_A3="$(sync_home "${HOME_A}")"
check "A 拿到了 B 新建的会话" "[[ -f '${HOME_A}/sessions/verify-from-b.json' ]]"
check "B 的会话来源标记没被 A 改写" "grep -q 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' '${HOME_A}/sessions/verify-from-b.json'"

head_line "A 删除 → B 跟着删"
rm -f "${HOME_A}/sessions/verify-from-b.json"
sync_home "${HOME_A}" >/dev/null
sync_home "${HOME_B}" >/dev/null
check "B 上的对应会话也被删掉" "[[ ! -f '${HOME_B}/sessions/verify-from-b.json' ]]"
sync_home "${HOME_A}" >/dev/null
check "再同步一轮不会把它复活" "[[ ! -f '${HOME_A}/sessions/verify-from-b.json' && ! -f '${HOME_B}/sessions/verify-from-b.json' ]]"

head_line "没有变化时不重传"
OUT_IDLE="$(sync_home "${HOME_A}")"
check "第二轮 uploaded=0" "echo \"\${OUT_IDLE}\" | grep -q '\"uploaded\": 0'"
check "第二轮 downloaded=0" "echo \"\${OUT_IDLE}\" | grep -q '\"downloaded\": 0'"

head_line "服务端状态"
STATUS="$(verify_home "${HOME_A}" test 2>&1)"
echo "${STATUS}" | tail -14 | sed 's/^/    /'
check "测试连接成功" "echo \"\${STATUS}\" | grep -q '\"ok\": true'"

head_line "结果"
printf '  通过 %d，失败 %d\n' "${PASS}" "${FAIL}"
[[ "${FAIL}" -eq 0 ]] || exit 1
