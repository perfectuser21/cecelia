#!/usr/bin/env bash
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1
unit=cecelia-director.service
current=/opt/cecelia-director/current
releases=/mnt/openclaw_data/cecelia-director

probe() {
  local dir=$1 pid code
  systemctl is-active --quiet "$unit" || return 1
  pid=$(systemctl show -p MainPID --value "$unit") || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$(readlink -f "/proc/$pid/cwd")" == "$dir/packages/mcp-readonly" ]] || return 1
  [[ "$(readlink -f "/proc/$pid/exe")" == /usr/bin/node ]] || return 1
  ss -H -lntp 'sport = :8788' | grep -E "127[.]0[.]0[.]1:8788 .*pid=$pid," >/dev/null || return 1
  code=$(curl --noproxy '*' -sS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/mcp) || return 1
  [[ "$code" == 405 && "$(systemctl show -p MainPID --value "$unit")" == "$pid" ]]
}

ready() {
  local attempt
  for attempt in {1..20}; do
    if probe "$1"; then return 0; fi
    sleep 1
  done
  return 1
}

point() {
  ln -s "$1" "$swap/next" && mv -Tf "$swap/next" "$current"
}

finish() {
  local rc=$?
  trap - EXIT INT TERM HUP
  if [[ "$rc" != 0 && "$previous" != "$target" && "$(readlink "$current")" == "$target" ]]; then
    if ! point "$previous" || ! systemctl restart "$unit" || ! ready "$previous"; then
      echo 'Director 回退未确认' >&2
      exit 2
    fi
  fi
  if [[ "$rc" != 0 && "$(readlink "$current")" == "$previous" && -d "$target" && "$previous" != "$target" ]]; then
    mv -T "$target" "$stage/failed"
  fi
  rmdir "$swap" 2>/dev/null || true
  rmdir "$stage" 2>/dev/null || true
  exit "$rc"
}

verify_files() {
  local folder=$1 entry file
  git ls-tree -r "$sha" -- package.json package-lock.json packages/mcp-readonly/package.json packages/mcp-readonly/director.js packages/mcp-readonly/src |
    while IFS=$'\t' read -r entry file; do
      [[ -f "$folder/$file" && ! -L "$folder/$file" && "$(git hash-object --no-filters "$folder/$file")" == "${entry##* }" ]] || exit 1
    done
}

release() {
  sha=$1
  [[ "$sha" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$sha" ]]
  git merge-base --is-ancestor "$sha" refs/remotes/origin/main
  previous=$(readlink "$current")
  [[ "$previous" == "$releases/"* && "${previous#"$releases/"}" =~ ^[a-f0-9]{40}$ && "$(realpath "$previous")" == "$previous" ]]
  git merge-base --is-ancestor "${previous##*/}" "$sha"
  target="$releases/$sha"
  if [[ "$previous" == "$target" ]]; then
    verify_files "$target"
    ready "$target"
    return
  fi
  [[ ! -e "$target" && ! -L "$target" ]]
  stage=$(mktemp -d "$releases/.stage.XXXXXXXX")
  swap=$(mktemp -d "$(dirname "$current")/.swap.XXXXXXXX")
  trap finish EXIT
  trap 'exit 1' INT TERM HUP
  mkdir "$stage/app"
  git archive "$sha" package.json package-lock.json packages/mcp-readonly | tar -x -C "$stage/app"
  (cd "$stage/app" && timeout 240 npm ci --workspace=packages/mcp-readonly --omit=dev --ignore-scripts --no-audit --no-fund) >&2
  [[ "$(readlink "$current")" == "$previous" && "$(git rev-parse HEAD)" == "$sha" ]]
  verify_files "$stage/app"
  mv -T "$stage/app" "$target"
  point "$target"
  systemctl restart "$unit"
  ready "$target"
}

if [[ "${BASH_SOURCE[0]:-}" == "" ]]; then
  [[ "$(hostname)" == ubuntu-s-* && "$PWD" == /root/cecelia && "$(/usr/bin/node -p 'process.versions.node.split(".")[0]')" == 20 ]]
  [[ "$(systemctl show -p User --value "$unit")" == cecelia-director ]]
  exec 9>logs/brain-release.lock
  flock -x -w 90 9
  release "$1"
  printf '%s\n' "$1"
fi
