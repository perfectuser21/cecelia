#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/bluegreen-public-key-docker.XXXXXX")"
BLUE="cecelia-poteto-key-blue-$$"
GREEN="cecelia-poteto-key-green-$$"
trap 'docker rm -f "$BLUE" "$GREEN" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

if ! docker info >/dev/null 2>&1; then
  echo "SKIP: Docker daemon 不可用，真实 blue→green 公钥验收交给具备 daemon 的 CI runner"
  exit 0
fi

IMAGE="${BLUEGREEN_PUBLIC_KEY_TEST_IMAGE:-node:22-alpine}"
node - "$TMP" <<'NODE'
const { generateKeyPairSync, sign, createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const dir = process.argv[2];
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).trimEnd();
const message = Buffer.from('poteto-real-docker-bluegreen');
writeFileSync(`${dir}/public.pem`, pem);
writeFileSync(`${dir}/message.base64`, message.toString('base64'));
writeFileSync(`${dir}/signature.base64`, sign(null, message, privateKey).toString('base64'));
writeFileSync(`${dir}/fingerprint`, createHash('sha256').update(pem).digest('hex'));
NODE

PUBLIC_KEY="$(cat "$TMP/public.pem")"
docker run -d --name "$BLUE" -e "POTETO_INDEPENDENT_E2E_PUBLIC_KEY=$PUBLIC_KEY" \
  -e 'PLAIN_BLUEGREEN_VALUE=kept' "$IMAGE" sh -c 'while :; do sleep 60; done' >/dev/null

# shellcheck disable=SC1091
source "$REPO_ROOT/scripts/lib/bluegreen.sh"
ENV_FILE="$TMP/green.env"
bluegreen_green_run_args "$BLUE" "$ENV_FILE"

[[ "$GREEN_RUN_ARGS" != *"BEGIN PUBLIC KEY"* ]]
! grep -q -- '-----BEGIN PUBLIC KEY-----' "$ENV_FILE"
grep -qx 'POTETO_INDEPENDENT_E2E_PUBLIC_KEY' "$ENV_FILE"
grep -qx 'PLAIN_BLUEGREEN_VALUE=kept' "$ENV_FILE"

# GREEN_RUN_ARGS 只含无空格 token；这里走与 bluegreen_swap 相同的展开调用面。
# shellcheck disable=SC2086
RESULT=$(docker run --rm --name "$GREEN" ${GREEN_RUN_ARGS} \
  -e "TEST_MESSAGE_BASE64=$(cat "$TMP/message.base64")" \
  -e "TEST_SIGNATURE_BASE64=$(cat "$TMP/signature.base64")" \
  "$IMAGE" node -e '
    const { createHash, verify } = require("node:crypto");
    const pem = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY;
    const message = Buffer.from(process.env.TEST_MESSAGE_BASE64, "base64");
    const signature = Buffer.from(process.env.TEST_SIGNATURE_BASE64, "base64");
    process.stdout.write(`${createHash("sha256").update(pem).digest("hex")} ${verify(null, message, pem, signature)}`);
  ')

EXPECTED="$(cat "$TMP/fingerprint") true"
[[ "$RESULT" == "$EXPECTED" ]]
echo "PASS: 真实 Docker green 公钥 fingerprint=${RESULT% true} verify=true，单行 env 保持一致"
