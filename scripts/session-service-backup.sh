#!/bin/bash
set -euo pipefail

source_db=${MICA_BACKUP_DB:-/var/lib/mica-session-service/data/users/default-user/session.sqlite3}
backup_dir=${MICA_BACKUP_DIR:-/var/backups}
target="$backup_dir/mica-session-service-current.sqlite3"
temp="$target.next"
bun=${MICA_SESSION_BUN:-/opt/mica-session-service/bin/bun}
lock=${MICA_BACKUP_LOCK:-/run/mica-session-backup.lock}
minimum_free_bytes=${MICA_BACKUP_MIN_FREE_BYTES:-536870912}

mkdir -p "$backup_dir"
exec 9>"$lock"
if ! flock -n 9; then
  echo "A Session Service backup is already running" >&2
  exit 75
fi
if [[ ! -f "$source_db" ]]; then
  echo "Session Service database not found: $source_db" >&2
  exit 66
fi

source_bytes=$(stat -c %s "$source_db")
available_bytes=$(df -B1 --output=avail "$backup_dir" | tail -n 1 | tr -d ' ')
required_bytes=$((source_bytes + minimum_free_bytes))
if (( available_bytes < required_bytes )); then
  echo "Insufficient disk for a complete snapshot: need $required_bytes bytes, have $available_bytes" >&2
  exit 70
fi

cleanup_temp() {
  rm -f -- "$temp"
}
trap cleanup_temp EXIT

# VACUUM INTO reads a consistent SQLite snapshot while the service is live and
# also omits free pages. The previous good snapshot stays in place until this
# one has been verified and atomically renamed.
DB="$source_db" OUT="$temp" "$bun" -e '
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.DB, { strict: true });
  try {
    db.exec("PRAGMA busy_timeout=30000; VACUUM INTO " + JSON.stringify(process.env.OUT));
  } finally {
    db.close();
  }
'
chmod 0600 "$temp"

SOURCE_DB="$source_db" SNAPSHOT="$temp" "$bun" -e '
  import { Database } from "bun:sqlite";
  const source = new Database(process.env.SOURCE_DB, { readonly: true, strict: true });
  const snapshot = new Database(process.env.SNAPSHOT, { readonly: true, strict: true });
  try {
    const schema = (db) => db
      .query("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1")
      .get()?.version;
    const sessions = (db) => db.query("SELECT COUNT(*) AS n FROM sessions").get()?.n;
    const sourceSchema = schema(source);
    const snapshotSchema = schema(snapshot);
    if (sourceSchema !== snapshotSchema)
      throw new Error(`snapshot schema ${snapshotSchema} does not match source schema ${sourceSchema}`);
    const sourceSessions = sessions(source);
    const snapshotSessions = sessions(snapshot);
    if (sourceSessions !== snapshotSessions)
      throw new Error(`snapshot has ${snapshotSessions} sessions; source has ${sourceSessions}`);
    console.log(JSON.stringify({ schema: snapshotSchema, sessions: snapshotSessions }));
  } finally {
    source.close();
    snapshot.close();
  }
'

mv -f -- "$temp" "$target"
trap - EXIT

# There is exactly one production database snapshot. Keep unrelated package
# manager backups under /var/backups, but never accumulate ad-hoc Mica copies.
find "$backup_dir" -mindepth 1 -maxdepth 1 -name 'mica-*' ! -name "$(basename "$target")" \
  -exec rm -rf -- {} +

printf 'snapshot=%s bytes=%s policy=single-generation\n' "$target" "$(stat -c %s "$target")"
