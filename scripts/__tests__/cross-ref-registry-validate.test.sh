#!/usr/bin/env bash
# cross-ref-registry-validate.test.sh
# 验证 scripts/cross-ref-registry.yaml 格式完整性 + extract 命令可执行性

set -e

PASS=0
FAIL=0
YAML="scripts/cross-ref-registry.yaml"

# 切换到仓库根目录
cd "$(git rev-parse --show-toplevel)"

assert_nonzero() {
  local name="$1" actual="$2"
  if [[ "$actual" =~ ^[1-9][0-9]*$ ]]; then
    echo "✅ $name (output: $actual)"
    PASS=$((PASS+1))
  else
    echo "❌ $name (empty or zero output)"
    FAIL=$((FAIL+1))
  fi
}

[[ -f "$YAML" ]] && { echo "✅ YAML 文件存在"; PASS=$((PASS+1)); } || { echo "❌ YAML 文件不存在"; FAIL=$((FAIL+1)); }

for rule in task-types skill-names; do
  grep -Eq "^[[:space:]]*- id: ${rule}$" "$YAML" && { echo "✅ 规则存在: $rule"; PASS=$((PASS+1)); } || { echo "❌ 规则缺失: $rule"; FAIL=$((FAIL+1)); }
done

node scripts/check-cross-ref.mjs --all

TASK_TYPE_COUNT=$(node --input-type=module -e \
  "import { VALID_TASK_TYPES } from './packages/brain/src/task-router.js'; console.log(VALID_TASK_TYPES.length);" 2>/dev/null || echo "0")
assert_nonzero "task-types extract 输出类型数量" "$TASK_TYPE_COUNT"

SKILL_COUNT=$(node --input-type=module -e \
  "import { SKILL_WHITELIST } from './packages/brain/src/task-router.js'; console.log(Object.keys(SKILL_WHITELIST).length);" 2>/dev/null || echo "0")
assert_nonzero "skill-names extract 输出 skill 数量" "$SKILL_COUNT"

# ─── 结果汇总 ───
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  通过: $PASS  失败: $FAIL"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

[[ $FAIL -eq 0 ]] && exit 0 || exit 1
