#!/usr/bin/env bash
set +x
set -eu

if (( $# )); then
  echo 'Run set-password.sh without arguments. Supply the password at the prompt or on private stdin.' >&2
  exit 2
fi

helper="$(dirname "$0")/set-password.ts"
if [[ ! -t 0 ]]; then
  exec bun run "$helper"
fi

IFS= read -r -s -p 'Sync password (at least 8 characters): ' password
printf '\n' >&2
IFS= read -r -s -p 'Confirm password: ' confirmation
printf '\n' >&2
if [[ "$password" != "$confirmation" ]]; then
  echo 'Passwords differ.' >&2
  exit 1
fi
printf '%s' "$password" | bun run "$helper"
