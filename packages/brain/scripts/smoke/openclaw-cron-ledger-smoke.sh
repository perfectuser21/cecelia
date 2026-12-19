#!/usr/bin/env bash
# 验证 OpenClaw 采集命令已移除、历史排程仍可在测试库读写，
# 以及独立的模型额度查询能识别即将重置的账号。
set -euo pipefail
if ! node "$(dirname "${BASH_SOURCE[0]}")/../lib/smoke-production-guard.mjs" "${BRAIN_URL:-${BRAIN:-http://localhost:5221}}" "postgresql://${PGHOST:-localhost}:${PGPORT:-5432}/${PGDATABASE:-cecelia_test}"; then
  exit 0
fi
export PGDATABASE="${PGDATABASE:-cecelia_test}"

# 四级：smoke → scripts → brain → packages → 仓库根（三级只到 packages/，别少一级）
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$ROOT"
PSQL_DB="${PGDATABASE:-cecelia_test}"
echo "▶️  openclaw-cron-ledger smoke — db=$PSQL_DB"

cleanup() {
  psql -X -d "$PSQL_DB" -q -c \
    "DELETE FROM ops_schedule_entries WHERE source='openclaw' AND host_alias='smoke-mmv'" \
    >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

node packages/brain/scripts/smoke/openclaw-cron-ledger-check.mjs

echo "✅ openclaw-cron-ledger smoke 通过"
