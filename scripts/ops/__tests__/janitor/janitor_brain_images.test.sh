#!/usr/bin/env bash
set -euo pipefail

sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
mkdir -p "$sandbox"/{bin,.git,scripts/ops,tmp}
cp "$(dirname "$0")"/../../janitor-effects.sh "$sandbox/scripts/ops/"
sed 's|/tmp|$HOME/tmp|g' "$(dirname "$0")"/../../janitor.sh > "$sandbox/scripts/ops/janitor.sh"

for tool in python3 find dirname cat date df tail awk wc tr grep sed cut sort xargs mkdir; do
  ln -s "$(command -v "$tool")" "$sandbox/bin/$tool"
done
for tool in git python3; do
  [ -x "$sandbox/bin/$tool" ] || ln -s "$(command -v "$tool")" "$sandbox/bin/$tool"
done
(
  export HOME="$sandbox" GIT_CONFIG_NOSYSTEM=1
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
  cd "$sandbox"
  git init -q -b main
  git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm base --allow-empty
  git remote add origin https://github.com/perfectuser21/cecelia.git
)
cat > "$sandbox/env" <<'ENV'
readonly PATH
find() { :; }
tee() { cat; }
ENV
cat > "$sandbox/bin/docker" <<'DOCKER'
#!/bin/bash
echo "$*" >> "$HOME/calls"
case "$1" in
  ps) echo running ;;
  inspect) echo sha256:111111111111 ;;
  images)
    for tag in candidate-6647b4f-12345678-1234-4321-8765-123456789abc unknown 1.2.3 prev-6647b4f latest blue-fallback active; do
      id=0479aad22f9f
      if [ "$tag" = active ]; then id=111111111111; fi
      case "$*" in
        *'{{.ID}}'*) echo "cecelia-brain:$tag $id" ;;
        *) echo "cecelia-brain:$tag" ;;
      esac
    done ;;
esac
DOCKER
chmod +x "$sandbox/bin/docker"

env -i HOME="$sandbox" PATH="$sandbox/bin" BASH_ENV="$sandbox/env" DISK_PCT=1 \
  /bin/bash "$sandbox/scripts/ops/janitor.sh" --mode daily > "$sandbox/output" 2>&1 || {
    cat "$sandbox/output"
    exit 1
  }
grep -Fx 'container prune -f --filter until=1h' "$sandbox/calls"
if grep -E '^(rmi|image (rm|prune)|system prune)( |$)' "$sandbox/calls"; then
  echo 'FAIL daily 误删 Brain 镜像'
  exit 1
fi
echo 'PASS daily 保留 Brain 镜像'
