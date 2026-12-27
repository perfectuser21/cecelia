#!/usr/bin/env bash
# gate3-trigger-deploy.sh — 触发一次 Brain HTTP 部署 webhook（Gate3 首次触发与重触发共用）
#
# 用法：DEPLOY_TOKEN=... bash scripts/ci/gate3-trigger-deploy.sh <brain_url>
# stdout：只输出 HTTP 状态码（curl 失败为 000）；不透传响应正文。
set -uo pipefail

BRAIN_URL="${1:?用法: gate3-trigger-deploy.sh <brain_url>}"
TARGET_SHA="${2:-${GITHUB_SHA:-}}"
PAYLOAD='{}'
if [[ -n "$TARGET_SHA" ]]; then
  [[ "$TARGET_SHA" =~ ^[a-f0-9]{40}$ ]] || { echo "非法 target_sha" >&2; exit 1; }
  PAYLOAD=$(jq -nc --arg sha "$TARGET_SHA" '{sha:$sha}')
fi
if [[ -n "${BRAIN_RELEASE_REPORT:-}" ]]; then
  if [[ "$TARGET_SHA" != "${GITHUB_SHA:-}" ]] || ! jq -e --arg target "$TARGET_SHA" '
    .target_sha == $target and .action == "deploy" and .deploy_required == true and
    (.order_checked_sha | type == "string" and test("^[a-f0-9]{40}$"))
  ' "$BRAIN_RELEASE_REPORT" >/dev/null; then
    echo '::error::DEPLOY_ORDER_UNKNOWN：无法核对目标、现役提交和迁移顺序。' >&2
    exit 1
  fi
fi
REQUEST_BUDGET="${3:-60}"
[[ "$REQUEST_BUDGET" =~ ^[0-9]+$ ]] && [ "$REQUEST_BUDGET" -gt 0 ] && [ "$REQUEST_BUDGET" -le 60 ] || exit 1
CONNECT_BUDGET=30; [ "$REQUEST_BUDGET" -ge 30 ] || CONNECT_BUDGET="$REQUEST_BUDGET"
RESP_FILE="$(mktemp "${TMPDIR:-/tmp}/cecelia-deploy-response.XXXXXX")"
trap 'rm -f "$RESP_FILE"' EXIT

HTTP_CODE=$(curl -s -o "$RESP_FILE" -w "%{http_code}" \
  -X POST "${BRAIN_URL}/api/brain/deploy" \
  -H "Authorization: Bearer ${DEPLOY_TOKEN:-}" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD" \
  --connect-timeout "$CONNECT_BUDGET" --max-time "$REQUEST_BUDGET" 2>/dev/null) || HTTP_CODE="000"

if [[ -n "${BRAIN_RELEASE_REPORT:-}" ]]; then
  log=""
  if [[ "$HTTP_CODE" == 202 ]]; then
    log=$(jq -r '.log // empty' "$RESP_FILE" 2>/dev/null || true)
    [[ "$log" =~ ^cecelia-deploy-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z\.log$ ]] || log=""
  fi
  node "$(dirname "$0")/deploy-evidence.mjs" "$BRAIN_RELEASE_REPORT" "$TARGET_SHA" trigger "$HTTP_CODE" "$log" || true
fi
echo "$HTTP_CODE"
