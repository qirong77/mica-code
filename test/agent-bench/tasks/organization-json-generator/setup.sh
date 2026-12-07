#!/bin/bash
set -euo pipefail

destination="${1:?usage: setup.sh <destination>}"
task_dir="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$destination"
cp \
  "$task_dir/departments.csv" \
  "$task_dir/employees.csv" \
  "$task_dir/projects.csv" \
  "$task_dir/schema.json" \
  "$destination/"

