#!/usr/bin/env bash
set -uo pipefail

log=$(mktemp) || exit 1
trap 'rm -- "$log"' EXIT
args=(ci --ignore-scripts --no-audit --no-fund)
npm "${args[@]}" 2>&1 | tee "$log"
status=$?
if [[ $status -eq 0 ]]; then
  exit 0
fi

if ! grep -Fxq 'npm error code EIDLETIMEOUT' "$log" ||
   ! grep -Fxq 'npm error Idle timeout reached for host `registry.npmjs.org:443`' "$log"; then
  exit "$status"
fi

printf '%s\n' 'npm registry 下载超时，使用同一个锁文件重试一次。'
npm "${args[@]}"
