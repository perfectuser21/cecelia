#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

cat > "$T/curl" <<'SH'
#!/bin/bash
case "$*" in
  *http://100.79.41.61:5221/api/brain/health*)
    echo probe >> "$HOME/events"
    [[ "$*" == *"--connect-timeout 3 "* && "$*" == *"--max-time 8 "* ]] || exit 2
    if [[ "$FAULT" == transient && ! -f "$HOME/retry" ]]; then
      touch "$HOME/retry"
      exit 28
    fi
    printf '%s\n%s' "$BODY" "$CODE"
    if [[ "$FAULT" == timeout ]]; then exit 28; fi
    ;;
  *https://api.day.app/fixture/*)
    echo alert >> "$HOME/events"
    exit "$PUSH_RC"
    ;;
  *) exit 2 ;;
esac
SH
cat > "$T/docker" <<'SH'
#!/bin/bash
echo docker >> "$HOME/events"
SH
cat > "$T/psql" <<'SH'
#!/bin/bash
echo db >> "$HOME/events"
if [[ "$*" == *scheduler_jobs_expected* ]]; then echo 6; else echo '6|6'; fi
SH
chmod +x "$T"/{curl,docker,psql}

check() {
  : > "$T/events"
  env -i HOME="$T" BARK_TOKEN=fixture DMS_STATE_DIR="$T" DMS_CURL="$T/curl" \
    DMS_PSQL="$T/psql" DMS_DOCKER="$T/docker" DMS_ORBCTL=/usr/bin/false \
    DOCKER_ENGINE_RETRY_SECONDS=0 BODY="$body" CODE="$code" FAULT="$fault" PUSH_RC="$push" \
    /bin/bash "$ROOT/scripts/sentinel/dead-man-switch.sh" > "$T/out"
  actual=$(paste -sd ' ' "$T/events")
  if [[ "$actual" != "$1 docker db db" ]]; then
    cat "$T/out"
    echo "预期 $1 docker db db，实际 $actual" >&2
    exit 1
  fi
}

body='{"status":"healthy"}'
code=200
fault=timeout
push=22
check 'probe probe alert'
push=0
check 'probe probe alert'
check 'probe probe'
fault=transient
check 'probe probe'
fault=none
check probe
for code in 301 500; do
  check 'probe probe alert'
  code=200
  check probe
done
for body in '' 'broken' '{}' '["ok"]' '{"status":"unhealthy"}' '{"status":"ok"} {}'; do
  check 'probe probe alert'
  body='{"status":"ok"}'
  check probe
done
echo 'HTTP 探测、重试、告警冷却、恢复与后续巡检通过'
