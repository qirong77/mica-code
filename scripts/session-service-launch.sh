#!/bin/sh
set -eu

exec /opt/mica-session-service/bin/bun "$PWD/app/apps/session-service/src/main.ts"
