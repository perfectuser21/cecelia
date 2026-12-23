#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/scripts/check-agents-rules-sync.sh"

echo "========================================"
echo "  Smoke: check-agents-rules-sync.sh"
echo "========================================"

if [[ ! -f "$SCRIPT" ]]; then
  echo "FAILED: $SCRIPT not found"
  exit 1
fi

WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

# Scenario 1: matching content — 三方对账脚本以 KERNEL_CONTEXT.md 为正本，fixture 必须与之一致
KERNEL_FILE="$REPO_ROOT/packages/workflows/KERNEL_CONTEXT.md"
cp "$KERNEL_FILE" "$WORKDIR/a-sync.md"
cp "$KERNEL_FILE" "$WORKDIR/b-sync.md"

if bash "$SCRIPT" "$WORKDIR/a-sync.md" "$WORKDIR/b-sync.md" > "$WORKDIR/sync.log" 2>&1; then
  echo "PASS: Scenario 1 - matching content"
else
  echo "FAIL: Scenario 1 - should have exit 0"
  cat "$WORKDIR/sync.log"
  exit 1
fi

# Scenario 2: mismatched content
cat > "$WORKDIR/a-drift.md" <<'CONTENT'
<!-- HARD_RULES:BEGIN -->
1. 规则一
2. 规则二
<!-- HARD_RULES:END -->
CONTENT

cat > "$WORKDIR/b-drift.md" <<'CONTENT'
<!-- HARD_RULES:BEGIN -->
1. 规则一（被人手动改过）
2. 规则二
<!-- HARD_RULES:END -->
CONTENT

set +e
bash "$SCRIPT" "$WORKDIR/a-drift.md" "$WORKDIR/b-drift.md" > "$WORKDIR/drift.log" 2>&1
drift_exit_code=$?
set -e

if [[ "$drift_exit_code" -eq 0 ]]; then
  echo "FAIL: Scenario 2 - expected non-zero exit"
  cat "$WORKDIR/drift.log"
  exit 1
fi

if ! grep -q "不一致" "$WORKDIR/drift.log"; then
  echo "FAIL: Scenario 2 - missing '不一致' in output"
  cat "$WORKDIR/drift.log"
  exit 1
fi

echo "PASS: Scenario 2 - mismatch detection"

# 三份规则即使彼此一致，也不能把开发方法交回旧分流或在合并时提前结案。
for entry in "$KERNEL_FILE" "$REPO_ROOT/.claude/CLAUDE.md" "$REPO_ROOT/AGENTS.md"; do
  rule=$(grep -E '^11\. ' "$entry" || true)
  for term in 'P-Stack' '/dev' 'PLAY' 'Babysit' 'Shipping'; do
    if [[ "$rule" != *"$term"* ]]; then
      echo "FAIL: $entry 编程入口缺少 $term"
      exit 1
    fi
  done
  if grep -Eq 'check-dod-mapping|DevGate（强制门禁）|失败时继续编码|修 bug 前必须先写|隔离副本破坏真实实现' "$entry" ||
      ! grep -Fq 'scripts/facts-check.mjs' "$entry" ||
      ! grep -Fq 'scripts/check-version-sync.sh' "$entry" ||
      ! grep -Fq '业务回归必须调用真实生产实现或入口' "$entry" ||
      grep -Fq '小改动 / 大功能三条路径' "$entry" ||
      grep -Fq '"status":"completed","result":{"pr_url":"...","merged":true}' "$entry"; then
    echo "FAIL: $entry 未沿用统一编程入口与完整交付"
    exit 1
  fi
done

# Scenario 3: check real files
if bash "$SCRIPT" "$REPO_ROOT/.claude/CLAUDE.md" "$REPO_ROOT/AGENTS.md" > "$WORKDIR/real.log" 2>&1; then
  echo "PASS: Scenario 3 - real files in sync"
else
  echo "FAIL: Scenario 3 - real files out of sync"
  cat "$WORKDIR/real.log"
  exit 1
fi

echo "✅ All scenarios passed"
