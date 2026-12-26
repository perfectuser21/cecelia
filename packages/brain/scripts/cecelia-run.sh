#!/usr/bin/env bash
set -euo pipefail

for arg in "$@"; do
  [[ "$arg" == --dry-run ]] || continue

  task_id="${1:-}"
  if [[ "$task_id" == --dry-run ]]; then task_id="${2:-}"; fi

  script="${BASH_SOURCE[0]}"
  while [[ -L "$script" ]]; do
    target=$(readlink "$script")
    if [[ "$target" == /* ]]; then
      script="$target"
    else
      script="$(dirname "$script")/$target"
    fi
  done
  root=$(cd "$(dirname "$script")/../../.." && pwd)
  sid=$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]' || python3 -c 'import uuid; print(uuid.uuid4())')
  printf 'CECELIA_DISPATCH=1 CECELIA_LAUNCHED_BY=cecelia-run HARNESS_TASK_ID=%s CLAUDE_SESSION_ID=%s bash %s/scripts/claude-launch.sh -p <prompt>\n' "$task_id" "$sid" "$root"
  exit 0
done

printf '%s\n' '{"success":false,"error":"claude_channel_retired"}' >&2
exit 1
