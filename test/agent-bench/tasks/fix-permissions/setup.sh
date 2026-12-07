#!/bin/bash
set -euo pipefail

destination="${1:?usage: setup.sh <destination>}"
task_dir="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$destination"
cp "$task_dir/process_data.sh" "$destination/process_data.sh"
chmod 0644 "$destination/process_data.sh"

