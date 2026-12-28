#!/usr/bin/env bash
set -euo pipefail
export GIT_NO_REPLACE_OBJECTS=1

acquire_release_lock() {
  local rc
  flock -E 42 -x -w 90 9 && return 0
  rc=$?
  # 仅在尚未进入发布流程的锁超时时允许重新核验。
  if [[ "$rc" == 42 ]]; then
    printf 'locked %s\n' "$1"
    exit 0
  fi
  return "$rc"
}

verify_running() {
  local sha=$1 dir
  dir="$releases/$sha"
  [[ "$(realpath "$dir")" == "$dir" && "$(readlink "$current")" == "$dir" ]]
  verify_files "$dir"
  ready "$dir"
  [[ "$(readlink "$current")" == "$dir" ]]
}

reconcile() {
  local requested=$1 active live inputs changed orphan
  [[ "$requested" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$requested" ]]
  git merge-base --is-ancestor "$requested" refs/remotes/origin/main
  active=$(readlink "$current")
  live=${active##*/}
  [[ "$live" =~ ^[a-f0-9]{40}$ && "$active" == "$releases/$live" ]]
  [[ "$(git rev-parse --verify "$live^{commit}")" == "$live" ]]
  git merge-base --is-ancestor "$live" "$requested"
  verify_running "$live"
  if [[ "$live" != "$requested" ]]; then
    inputs=$(git show "$requested:packages/brain/src/lib/director-inputs.js")
    changed=$("${director_node:-node}" --input-type=module -e "$inputs
      process.stdout.write(String(directorChanged(process.argv[1], process.argv[2], process.cwd())))" "$live" "$requested")
    [[ "$(readlink "$current")" == "$active" && "$(git rev-parse HEAD)" == "$requested" ]]
    if [[ "$changed" == false ]]; then
      verify_running "$live"
      [[ "$(git rev-parse HEAD)" == "$requested" ]]
      printf 'equivalent %s\n' "$live"
      return
    fi
    [[ "$changed" == true ]]
    if [[ -d "$releases/$requested" && ! -L "$releases/$requested" ]]; then
      orphan=$(mktemp -d "$releases/.orphan.XXXXXXXX")
      mv -T "$releases/$requested" "$orphan/app"
    fi
    release "$requested"
    verify_running "$requested"
  fi
  [[ "$(git rev-parse HEAD)" == "$requested" ]]
  printf '%s\n' "$requested"
}

if [[ "${BASH_SOURCE[0]:-}" == "" ]]; then
  [[ "$1" =~ ^[a-f0-9]{40}$ && "$(hostname)" == ubuntu-s-* && "$PWD" == /root/cecelia ]]
  director_node=/usr/bin/node
  [[ "$("$director_node" -p 'process.versions.node.split(".")[0]')" == 20 ]]
  exec 9>logs/brain-release.lock
  acquire_release_lock "$1"
  [[ "$(git rev-parse HEAD)" == "$1" ]]
  git merge-base --is-ancestor "$1" refs/remotes/origin/main
  host=$(git show "$1:scripts/deploy/director-host.sh")
  # shellcheck source=scripts/deploy/director-host.sh
  source /dev/stdin <<< "$host"
  [[ "$(systemctl show -p User --value "$unit")" == cecelia-director ]]
  reconcile "$1"
fi
