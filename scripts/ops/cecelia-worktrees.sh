#!/usr/bin/env bash
# 每日独立入口。默认预览，仅 CECELIA_WORKTREE_APPLY=1 启用回收。
set -euo pipefail

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --dry-run ) ]]; then
  echo '用法：cecelia-worktrees.sh [--dry-run]' >&2
  exit 2
fi
[[ "$HOME" == /* && "$HOME" != / && -d "$HOME/perfect21/cecelia/.git" ]] || exit 1
export PATH="${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin"
unset CLEANUP_TASK_ID
if [[ $# -eq 0 && "${CECELIA_WORKTREE_APPLY:-}" == 1 && "${DRY_RUN-0}" == 0 ]]; then
  export DRY_RUN=0
else
  export DRY_RUN=1
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
exec python3 -I "$here/../dev/worktree/accepted_cleanup.py" "$HOME/perfect21/cecelia"
