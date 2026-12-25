#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

cat > "$T/psql" <<'SH'
#!/bin/bash
[[ "$FAULT" != DB ]] || exit 1
if [[ "$*" = *scheduler_jobs_expected* ]]; then echo 6; else echo '6|6'; fi
SH
cat > "$T/curl" <<'SH'
#!/bin/bash
if [[ "$*" == *"/api/brain/health"* ]]; then
  printf '%s\n200' '{"status":"healthy"}'
  exit 0
fi
echo alert >> "$HOME/calls"
exit "$CURL_RC"
SH
chmod +x "$T/psql" "$T/curl"

run_check() {
  local fault=$1 docker=/usr/bin/true rc=0 expected=0
  if [[ "$fault" = Docker ]]; then docker=/usr/bin/false; fi
  if [[ "$fault" = DB ]]; then expected=1; fi
  env -i HOME="$T" FAULT="$fault" CURL_RC="$2" BARK_TOKEN=fixture \
    DMS_STATE_DIR="$T" DMS_PSQL="$T/psql" DMS_CURL="$T/curl" \
    DMS_DOCKER="$docker" DMS_ORBCTL=/usr/bin/true DOCKER_ENGINE_RETRY_SECONDS=0 \
    /bin/bash "$ROOT/scripts/sentinel/dead-man-switch.sh" || rc=$?
  test "$rc" = "$expected"
  test "$(wc -l < "$T/calls")" -eq "$3"
}

failed=0
for fault in DB Docker; do
  state="$T/dead-man-switch.last-alert"
  if [[ "$fault" = Docker ]]; then state="$T/dead-man-switch.docker-last-alert"; fi
  : > "$T/calls"
  run_check "$fault" 22 1
  if [[ -e "$state" ]]; then
    echo "$fault 推送失败仍写入冷却" >&2
    failed=1
    continue
  fi
  run_check "$fault" 0 2
  test -s "$state"
  run_check "$fault" 0 2
  run_check healthy 0 2
  test ! -e "$state"
  echo "$fault 推送失败重试、成功去重、恢复清除通过"
done
exit "$failed"
