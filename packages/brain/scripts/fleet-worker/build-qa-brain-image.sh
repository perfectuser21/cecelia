#!/usr/bin/env bash
# 只构建本地依赖镜像，输出供 poteto-qa-release.py stage --brain-image 使用的不可变 ID。
set -euo pipefail
revision=${1:-}
[[ $# == 1 && "$revision" =~ ^[0-9a-f]{40}$ ]] || { echo '需要完整 Git 提交' >&2; exit 2; }
repo=$(git rev-parse --show-toplevel)
[[ $(git --no-replace-objects -C "$repo" rev-parse "$revision^{commit}") == "$revision" ]]
base=sha256:aeaf290525a623a2182fdce5376ca914e9de2d0b1bab0ba18d7d07b9ea379033
[[ $(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$base") == "$base linux/arm64" ]]
work=$(mktemp -d)
tag="cecelia/qa-deps-base:$(basename "$work" | tr '[:upper:]' '[:lower:]')"
cleanup() {
  if [[ $(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null || true) == "$base" ]]; then
    docker image rm "$tag" >/dev/null
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$work/packages/brain"
for file in package.json package-lock.json packages/brain/package.json; do
  git --no-replace-objects -C "$repo" show "$revision:$file" > "$work/$file"
done
lock=$(shasum -a 256 "$work/package-lock.json" | cut -d ' ' -f1)
docker image tag "$base" "$tag"
target="cecelia/brain-qa:$revision-${tag##*:}"
docker build --pull=false --platform=linux/arm64 --tag "$target" \
  --label "org.cecelia.qa.base=$base" --label "org.cecelia.qa.lock=$lock" \
  --build-arg "BASE=$tag" -f - "$work" >&2 <<'DOCKER'
ARG BASE=cecelia/qa-deps-base:local
FROM ${BASE} AS dependencies
WORKDIR /dependencies
COPY --chown=cecelia:cecelia package.json package-lock.json ./
COPY --chown=cecelia:cecelia packages/ ./packages/
RUN npm ci --workspace=packages/brain --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
FROM ${BASE}
# /workspace 在隔离容器中是空的 tmpfs。Node 从上级目录解析工作区的运行依赖。
COPY --from=dependencies /dependencies/node_modules /node_modules
COPY --from=dependencies /dependencies/packages/brain/node_modules /node_modules
DOCKER
image=$(docker image inspect --format '{{.Id}}' "$target")
git --no-replace-objects -C "$repo" archive "$revision" | docker run --rm -i --pull=never \
  --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=65534:65534 \
  --memory=512m --pids-limit=128 --cpus=1 --tmpfs=/tmp:rw,noexec,nosuid,size=16m \
  --tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700 \
  --workdir=/workspace --env=HOME=/tmp --entrypoint=/bin/sh "$image" -ceu '
    tar -xf - -C /workspace
    node --input-type=module -e "import {runOpsNotionPush} from \"./packages/brain/src/notion-push-sync.js\"; if(typeof runOpsNotionPush !== \"function\")process.exit(1)"
  ' >&2
printf '%s\n' "$image"
