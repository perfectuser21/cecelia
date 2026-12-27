#!/usr/bin/env bash
# 定时入口。DRY_RUN=1 预览，GRACE_SECONDS 默认 3600。无标记树可传 CLEANUP_TASK_ID。
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
exec python3 -I "$here/../../../scripts/dev/worktree/accepted_cleanup.py" "${REPO:-/Users/administrator/perfect21/cecelia}"
