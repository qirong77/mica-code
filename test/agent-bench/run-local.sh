#!/bin/bash
set -euo pipefail

BENCH_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$BENCH_DIR/../.." && pwd)"
MICA_BIN="${MICA_BENCH_MICA_BIN:-$HOME/.local/bin/mica}"
MODEL="${MICA_BENCH_MODEL:-us-codexgo/gpt-6.2-sol}"
VARIANT="${MICA_BENCH_VARIANT:-high}"
TIMEOUT_SEC="${MICA_BENCH_TIMEOUT_SEC:-600}"
ARTIFACT_BASE="${MICA_BENCH_ARTIFACT_DIR:-$BENCH_DIR/.artifacts}"
KEEP_TEMP="${MICA_BENCH_KEEP_TEMP:-0}"
TASK_ARG="${1:-all}"
ORACLE=0
if [[ "${2:-}" == "--oracle" ]]; then ORACLE=1; fi

case "$TASK_ARG" in
  all) TASKS=(fix-permissions organization-json-generator) ;;
  fix-permissions|organization-json-generator) TASKS=("$TASK_ARG") ;;
  *)
    echo "Usage: $0 [all|fix-permissions|organization-json-generator] [--oracle]" >&2
    exit 2
    ;;
esac

if [[ $ORACLE -eq 0 ]]; then
  command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
  command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
  command -v sqlite3 >/dev/null || { echo "sqlite3 is required" >&2; exit 1; }
  [[ -x "$MICA_BIN" ]] || { echo "Mica executable not found: $MICA_BIN" >&2; exit 1; }
  [[ -f "$HOME/.mica/settings.sqlite3" ]] || {
    echo "Local Mica settings not found: $HOME/.mica/settings.sqlite3" >&2
    exit 1
  }
fi

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
RUN_DIR="$ARTIFACT_BASE/$RUN_ID"
mkdir -p "$RUN_DIR"
SUMMARY="$RUN_DIR/summary.tsv"
printf 'task\tstatus\tagent_exit\tverify_exit\tduration_ms\tsession_id\n' > "$SUMMARY"
TEMP_DIRS=()

cleanup() {
  if [[ "$KEEP_TEMP" != "1" ]]; then
    for dir in "${TEMP_DIRS[@]:-}"; do
      [[ -n "$dir" && -d "$dir" ]] && rm -rf "$dir"
    done
  else
    for dir in "${TEMP_DIRS[@]:-}"; do
      [[ -n "$dir" ]] && echo "kept temp: $dir"
    done
  fi
}
trap cleanup EXIT

seed_home() {
  local home="$1"
  mkdir -p "$home"
  if [[ $ORACLE -eq 0 ]]; then
    sqlite3 "$HOME/.mica/settings.sqlite3" ".backup '$home/settings.sqlite3'"
    chmod 0600 "$home/settings.sqlite3"
  fi
}

run_command_with_timeout() {
  local timeout_sec="$1"
  shift
  "$@" &
  local command_pid=$!
  (
    sleep "$timeout_sec"
    if kill -0 "$command_pid" 2>/dev/null; then
      echo "benchmark command timed out after ${timeout_sec}s" >&2
      kill -TERM "$command_pid" 2>/dev/null || true
      sleep 2
      kill -KILL "$command_pid" 2>/dev/null || true
    fi
  ) &
  local watchdog_pid=$!
  local status=0
  wait "$command_pid" || status=$?
  kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true
  return "$status"
}

run_task() {
  local task="$1"
  local task_dir="$BENCH_DIR/tasks/$task"
  local work_dir home logs started_ms finished_ms duration_ms agent_exit verify_exit session_id status
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/mica-agent-bench-${task}-work.XXXXXX")"
  home="$(mktemp -d "${TMPDIR:-/tmp}/mica-agent-bench-${task}-home.XXXXXX")"
  TEMP_DIRS+=("$work_dir" "$home")
  logs="$RUN_DIR/$task"
  mkdir -p "$logs"
  seed_home "$home"
  "$task_dir/setup.sh" "$work_dir"

  echo "[bench] task=$task work=$work_dir model=$MODEL variant=$VARIANT"
  started_ms="$(python3 -c 'import time; print(int(time.time() * 1000))')"
  agent_exit=0
  if [[ $ORACLE -eq 1 ]]; then
    case "$task" in
      fix-permissions) "$task_dir/oracle.sh" "$work_dir" > "$logs/agent.log" 2> "$logs/agent.err" ;;
      organization-json-generator) python3 "$task_dir/oracle.py" "$work_dir" > "$logs/agent.log" 2> "$logs/agent.err" ;;
    esac || agent_exit=$?
  else
    (
      unset MICA_SESSION_SERVICE_URL
      export MICA_HOME="$home"
      export MICA_LOG_DIR="$logs/mica-logs"
      run_command_with_timeout "$TIMEOUT_SEC" \
        "$MICA_BIN" exec --json --dir "$work_dir" --model "$MODEL" --variant "$VARIANT" \
        "$(cat "$task_dir/prompt.md")"
    ) > "$logs/events.jsonl" 2> "$logs/stderr.log" || agent_exit=$?
  fi
  finished_ms="$(python3 -c 'import time; print(int(time.time() * 1000))')"
  duration_ms=$((finished_ms - started_ms))
  session_id=""
  if [[ -f "$logs/events.jsonl" ]]; then
    session_id="$(jq -r 'select(.type == "thread.started") | .thread_id' "$logs/events.jsonl" | head -1)"
  fi

  verify_exit=0
  python3 "$task_dir/verify.py" "$work_dir" > "$logs/verify.log" 2>&1 || verify_exit=$?
  if [[ $agent_exit -eq 0 && $verify_exit -eq 0 ]]; then status=PASS; else status=FAIL; fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$task" "$status" "$agent_exit" "$verify_exit" "$duration_ms" "$session_id" >> "$SUMMARY"
  echo "[bench] result=$status task=$task duration=$((duration_ms / 1000))s agent_exit=$agent_exit verify_exit=$verify_exit"
  cat "$logs/verify.log"
  [[ "$status" == PASS ]]
}

failed=0
for task in "${TASKS[@]}"; do
  if ! run_task "$task"; then failed=1; fi
done

echo "[bench] evidence=$RUN_DIR"
column -t -s $'\t' "$SUMMARY" 2>/dev/null || cat "$SUMMARY"
exit "$failed"

