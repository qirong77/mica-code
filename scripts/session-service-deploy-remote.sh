#!/bin/bash
set -euo pipefail

archive=${1:?release archive required}
version=${2:?release version required}
release=${3:?release id required}

if [[ ! "$version" =~ ^[A-Za-z0-9._:+-]{1,200}$ ]]; then
  echo "Invalid release version" >&2
  exit 64
fi
if [[ ! "$release" =~ ^[A-Za-z0-9._-]{1,120}$ ]]; then
  echo "Invalid release id" >&2
  exit 64
fi

root=/opt/mica-session-service
current="$root/current"
releases="$root/releases"
release_root="$releases/$release"
release_app="$release_root/app"
status_dir="$root/deployments"
status="$status_dir/$release.json"
log_dir="$root/deployments/logs"
service=mica-session-service.service
health_url=http://127.0.0.1:9877/health
bun="$root/bin/bun"
data_root=/var/lib/mica-session-service/data
user_id=default-user
database="$data_root/users/$user_id/session.sqlite3"

mkdir -p "$releases" "$status_dir" "$log_dir"
exec 9>"/run/mica-session-deploy.lock"
if ! flock -n 9; then
  echo "Another session-service deployment is already running" >&2
  exit 75
fi

write_status() {
  local phase=$1 result=$2 detail=${3:-}
  "$bun" -e '
    import { renameSync } from "node:fs";
    const [file, release, version, phase, result, detail] = process.argv.slice(1);
    await Bun.write(file + ".tmp", JSON.stringify({
      release, version, phase, result,
      detail: detail || undefined,
      updatedAt: new Date().toISOString(),
    }) + "\n");
    renameSync(file + ".tmp", file);
  ' "$status" "$release" "$version" "$phase" "$result" "$detail"
}

schema_version() {
  DB_PATH="$database" "$bun" -e '
    import { Database } from "bun:sqlite";
    const db = new Database(process.env.DB_PATH, { readonly: true, strict: true });
    try {
      const row = db.query("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get();
      console.log(row?.version ?? 0);
    } finally { db.close(); }
  '
}

wait_health() {
  local expected=${1:-}
  local deadline=$((SECONDS + 45))
  while (( SECONDS < deadline )); do
    local body
    if body=$(curl -fsS --max-time 2 "$health_url" 2>/dev/null); then
      if [[ -z "$expected" ]] || BODY="$body" EXPECTED="$expected" "$bun" -e '
        const value = JSON.parse(process.env.BODY);
        process.exit(value?.ok === true && value?.version === process.env.EXPECTED ? 0 : 1);
      '; then
        return 0
      fi
    fi
    sleep 0.25
  done
  return 1
}

switch_current() {
  local target=$1 next="$current.next"
  ln -sfn "$target" "$next"
  mv -Tf "$next" "$current"
}

rollback() {
  local reason=$1
  write_status rollback running "$reason"
  systemctl stop "$service" >/dev/null 2>&1 || true

  local current_schema
  current_schema=$(schema_version 2>/dev/null || echo unknown)
  if [[ ( ( "$schema_before" == 11 || "$schema_before" == 12 || "$schema_before" == 13 ) &&
          ( "$current_schema" == 12 || "$current_schema" == 13 || "$current_schema" == 14 ||
            "$current_schema" == 15 || "$current_schema" == 16 ) ) ||
        ( "$schema_before" == 14 && ( "$current_schema" == 15 || "$current_schema" == 16 ) ) ||
        ( "$schema_before" == 15 && "$current_schema" == 16 ) ]]; then
    DATA_ROOT="$data_root" USER_ID="$user_id" \
      "$bun" "$release_app/apps/session-service/src/storage/schema-rollback.ts" \
      --target "$schema_before" \
      >"$log_dir/$release-rollback-schema.log" 2>&1 || {
        write_status rollback failed "schema rollback failed after $reason"
        return 1
      }
  elif [[ "$schema_before" != "$current_schema" ]]; then
    write_status rollback failed "unexpected schema $current_schema after $reason"
    return 1
  fi

  switch_current "$previous_target"
  systemctl start "$service"
  if wait_health "$previous_version"; then
    write_status rollback succeeded "$reason"
    return 0
  fi
  write_status rollback failed "old release health check failed after $reason"
  return 1
}

on_error() {
  local line=$1
  trap - ERR
  write_status failed failed "deployment command failed at line $line" || true
  rollback "deployment command failed at line $line" || true
  journalctl -u "$service" -n 120 --no-pager -o cat >"$log_dir/$release-service.log" 2>&1 || true
  exit 1
}
trap 'on_error $LINENO' ERR

write_status prepare running
if [[ ! -x "$bun" ]]; then
  echo "Missing Bun runtime at $bun" >&2
  exit 69
fi
if [[ ! -f "$database" ]]; then
  echo "Missing session database at $database" >&2
  exit 69
fi
if [[ ! -f "$archive" ]]; then
  echo "Missing release archive at $archive" >&2
  exit 66
fi

rm -rf "$release_root"
mkdir -p "$release_app"
tar -xzf "$archive" -C "$release_app"
printf 'MICA_SERVICE_VERSION=%s\n' "$version" >"$release_root/release.env"
chown -R mica-session:mica-session "$release_root"
chmod 755 "$release_root" "$release_app"

if [[ ! -L "$current" ]]; then
  legacy="$releases/legacy-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$legacy"
  cp -a "$root/app/." "$legacy/app/"
  printf 'MICA_SERVICE_VERSION=legacy-pre-atomic\n' >"$legacy/release.env"
  chown -R mica-session:mica-session "$legacy"
  switch_current "$legacy"
fi

previous_target=$(readlink -f "$current")
schema_before=$(schema_version)
if [[ "$schema_before" != 11 && "$schema_before" != 12 && "$schema_before" != 13 &&
      "$schema_before" != 14 && "$schema_before" != 15 && "$schema_before" != 16 ]]; then
  echo "Unsupported production schema v$schema_before" >&2
  exit 65
fi
previous_version=$(curl -fsS --max-time 3 "$health_url" 2>/dev/null \
  | "$bun" -e 'let s=""; for await (const c of Bun.stdin.stream()) s += new TextDecoder().decode(c); try { console.log(JSON.parse(s).version ?? "") } catch {}' \
  || true)

install -m 0644 /tmp/mica-session-service.unit "$root/$service.new"
if ! cmp -s "$root/$service.new" "/etc/systemd/system/$service"; then
  cp "/etc/systemd/system/$service" "$status_dir/$service.before-$release"
  install -m 0644 "$root/$service.new" "/etc/systemd/system/$service"
  systemctl daemon-reload
fi
rm -f "$root/$service.new"
install -m 0755 /tmp/mica-session-service-launch "$root/bin/launch-session-service"

write_status prepare succeeded
write_status switch running
switch_started=$(date +%s%3N)
systemctl stop "$service"
switch_current "$release_root"
systemctl start "$service"
if ! wait_health "$version"; then
  rollback "new release failed its health check" || true
  exit 70
fi
switch_finished=$(date +%s%3N)

write_status verify running
if ! curl -fsS --max-time 5 http://127.0.0.1:9877/v1/machines >/dev/null; then
  rollback "machines endpoint failed after health check" || true
  exit 70
fi

printf 'MICA_SERVICE_VERSION=%s\n' "$version" >"$release_root/release.env"
chown mica-session:mica-session "$release_root/release.env"
write_status deployed succeeded "cutover=$((switch_finished - switch_started))ms"
journalctl -u "$service" -n 80 --no-pager -o cat >"$log_dir/$release-service.log" 2>&1 || true

# Keep two known-good releases plus the current one. Paths are matched against
# the deployment id format only; no broad recursive cleanup is performed.
find "$releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' \
  | sort -rn \
  | tail -n +7 \
  | cut -d' ' -f2- \
  | while IFS= read -r old; do
      [[ "$old" == "$release_root" ]] && continue
      [[ "$old" == "$previous_target" ]] && continue
      rm -rf -- "$old"
    done

rm -f "$archive"
echo "Deployment $release completed"
