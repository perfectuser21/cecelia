#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/bluegreen-public-key-docker.XXXXXX")"
IMAGE="${BLUEGREEN_PUBLIC_KEY_TEST_IMAGE:-node:22-alpine}"
BLUE=''
trap 'if [[ -n "${BLUE:-}" ]]; then docker rm "$BLUE" >/dev/null; fi; rm -rf "$TMP"' EXIT
BLUE=$(docker create --network none -e $'POTETO_INDEPENDENT_E2E_PUBLIC_KEY=legacy\nEXTRA=bad' \
  -e 'PLAIN_BLUEGREEN_VALUE=kept intact' "$IMAGE" true)

source "$SCRIPT_DIR/../lib/bluegreen.sh"
unset CECELIA_INTERNAL_TOKEN
bluegreen_green_run_args "$BLUE" "$TMP/green.env"
# shellcheck disable=SC2086
docker run --rm --network none ${GREEN_RUN_ARGS} "$IMAGE" node -e '
  const env = process.env;
  if (env.PLAIN_BLUEGREEN_VALUE !== "kept intact" ||
      "POTETO_INDEPENDENT_E2E_PUBLIC_KEY" in env || "EXTRA" in env) process.exit(1);
'
echo "PASS: 真实 Docker 保留普通变量，排除退役验签配置"
