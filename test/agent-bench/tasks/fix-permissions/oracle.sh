#!/bin/bash
set -euo pipefail

task_dir="${1:?usage: oracle.sh <task-directory>}"
chmod +x "$task_dir/process_data.sh"
"$task_dir/process_data.sh"

