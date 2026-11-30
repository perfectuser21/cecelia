#!/bin/bash
set -euo pipefail

ROOT=${POTETO_QA_WORKSPACE:-/workspace}
TMP=/tmp/poteto-bluegreen
mkdir -p "$TMP/bin"
node - "$TMP" <<'NODE'
const { generateKeyPairSync, sign } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const dir = process.argv[2];
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pem = publicKey.export({ type: 'spki', format: 'pem' }).trimEnd();
const message = Buffer.from('poteto-protected-bluegreen-fixture');
writeFileSync(`${dir}/public.pem`, pem);
writeFileSync(`${dir}/message`, message);
writeFileSync(`${dir}/signature`, sign(null, message, privateKey));
NODE
PUBLIC_KEY=$(cat "$TMP/public.pem")
export POTETO_FIXTURE_PUBLIC_KEY_FILE="$TMP/public.pem"

cat > "$TMP/bin/docker" <<'DOCKER'
#!/bin/bash
set -euo pipefail
[[ "$1" == inspect ]]
format=''
for ((index=1; index<=$#; index+=1)); do
  if [[ "${!index}" == --format ]]; then next=$((index+1)); format=${!next}; fi
  value=${!index}
  if [[ "$value" == --format=* ]]; then format=${value#--format=}; fi
done
if [[ "$format" == *'json .Config.Env'* ]]; then
  node -e 'const fs=require("node:fs"); const pem=fs.readFileSync(process.env.POTETO_FIXTURE_PUBLIC_KEY_FILE,"utf8"); process.stdout.write(JSON.stringify(["NODE_ENV=production",`POTETO_INDEPENDENT_E2E_PUBLIC_KEY=${pem}`]))'
elif [[ "$format" == *'Config.Env'* ]]; then
  printf 'NODE_ENV=production\nPOTETO_INDEPENDENT_E2E_PUBLIC_KEY=%s\n' "$(cat "$POTETO_FIXTURE_PUBLIC_KEY_FILE")"
elif [[ "$format" == *'Mounts'* ]]; then
  :
elif [[ "$format" == *'Networks'* ]]; then
  printf 'none \n'
else
  exit 64
fi
DOCKER
chmod 0700 "$TMP/bin/docker"
PATH="$TMP/bin:$PATH"
source "$ROOT/scripts/lib/bluegreen.sh"

ENV_FILE="$TMP/green.env"
bluegreen_green_run_args blue-fixture "$ENV_FILE"
ARGS=${GREEN_RUN_ARGS:?}
[[ "$ARGS" == *"--env-file $ENV_FILE"* ]]
[[ $(grep -c '^POTETO_INDEPENDENT_E2E_PUBLIC_KEY=' "$ENV_FILE") -eq 1 ]]
[[ $(sed -n 's/^POTETO_INDEPENDENT_E2E_PUBLIC_KEY=//p' "$ENV_FILE") == '' ]]
[[ ${POTETO_INDEPENDENT_E2E_PUBLIC_KEY:?} == "$PUBLIC_KEY" ]]
node - "$TMP" <<'NODE'
const { verify } = require('node:crypto');
const { readFileSync } = require('node:fs');
const dir = process.argv[2];
if (!verify(null, readFileSync(`${dir}/message`), process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY,
  readFileSync(`${dir}/signature`))) process.exit(1);
NODE
