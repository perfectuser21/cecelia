#!/usr/bin/env bash
# quickcheck.sh — git push 前本地快速检查
#
# 本地只检查准备条件；完整组件单测由 GitHub 必需检查“源码保底通过”负责。
# 用法：bash scripts/quickcheck.sh
# 退出码：0 = 通过，1 = 失败

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 1
cd "$REPO_ROOT" || exit 1
command -v node >/dev/null || { echo '[QuickCheck] 缺少 node，push 被阻止' >&2; exit 1; }

_GIT_DIR=$(git rev-parse --absolute-git-dir) || exit 1
_GIT_COMMON=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1

# shellcheck source=scripts/lib/quickcheck-lock.sh
source "$REPO_ROOT/scripts/lib/quickcheck-lock.sh" || exit 1
acquire_lock_at() {
  acquire_quickcheck_lock "$1.lock" "$1.lockdir" || {
    echo "[QuickCheck] 等待 ${QUICKCHECK_LOCK_WAIT_SEC:-600}s 仍未拿到锁，push 被阻止" >&2
    exit 1
  }
}

acquire_lock_at "$_GIT_DIR/quickcheck-worktree"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BOLD='\033[1m'; RESET='\033[0m'

START_TIME=$(date +%s)
echo -e "\n${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
echo -e "${BOLD}  🔍 QuickCheck — push 前本地准备检查${RESET}"
echo -e "${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n"
echo '完整组件单测由 GitHub 必需检查“源码保底通过”验收。'

if ! BASE_REF=$(
  acquire_lock_at "$_GIT_COMMON/quickcheck"
  git fetch origin main --quiet 2>/dev/null || true
  git rev-parse --verify 'origin/main^{commit}' 2>/dev/null
); then
  echo '[QuickCheck] 缺少 origin/main 差异基线，push 被阻止' >&2
  exit 1
fi
if ! CHANGED_FILES=$(git -c core.quotePath=false diff --no-renames --name-only "${BASE_REF}...HEAD"); then
  echo '[QuickCheck] 无法读取真实变更范围，push 被阻止' >&2
  exit 1
fi
if ! git diff --check "${BASE_REF}...HEAD"; then
  echo '[QuickCheck] 差异格式检查失败，push 被阻止' >&2
  exit 1
fi

if [[ -z "$CHANGED_FILES" ]]; then
  echo -e "${YELLOW}无改动文件，准备检查无需执行包命令${RESET}"
  echo -e "${GREEN}${BOLD}✅ 本地准备检查通过（未运行完整单测）${RESET}\n"; exit 0
fi

echo -e "📂 改动文件数：$(echo "$CHANGED_FILES" | grep -c . 2>/dev/null || echo 0)\n"

# 工作树治理在沙箱内执行隔离验证，完整进程保护回归仍由必需 CI 执行。
branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
worktree_check=false
scoped_worktree=false
if [[ "$branch" =~ ^cp-f1scope-v1-worktree_tests-[a-f0-9]{16}$ ]]; then
  worktree_check=true
  scoped_worktree=true
elif [[ "$branch" == cp-* ]]; then
  worktree_check=true
  while IFS= read -r path; do
    case "$path" in
      scripts/ops/cecelia-worktrees.sh|scripts/dev/worktree/accepted_cleanup.py|scripts/dev/__tests__/accepted-worktree.test.mjs) ;;
      *) worktree_check=false; break ;;
    esac
  done <<< "$CHANGED_FILES"
fi
if [[ "$worktree_check" == true ]]; then
  head_sha=$(git rev-parse HEAD) || exit 1
  if [[ "$scoped_worktree" == true ]]; then
    F1_SCOPE_BRANCH="$branch" F1_SCOPE_BASE="$BASE_REF" F1_SCOPE_HEAD="$head_sha" \
      F1_SCOPE_RULES_PATH="$REPO_ROOT/packages/brain/src/workflow-foundation/director-f1-domains.js" \
      node scripts/ci/check-director-f1-scope.mjs || exit 1
  fi
  while IFS= read -r path; do
    [[ -f "$path" && ! -L "$path" ]] || { echo '[QuickCheck] 测试文件缺失或不是普通文件' >&2; exit 1; }
    case "$path" in
      *.test.mjs) node --check "$path" || exit 1 ;;
      *.sh) bash -n "$path" || exit 1 ;;
      *.py) python3 -c 'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_bytes(), filename=sys.argv[1])' "$path" || exit 1 ;;
      *) echo '[QuickCheck] 受限测试类型无效' >&2; exit 1 ;;
    esac
  done <<< "$CHANGED_FILES"
  process_cases='^(dev 验收通过后只回收一次，记录归属和可用空间变化|brain 验收通过后只回收一次，记录归属和可用空间变化|每日入口保留跨仓、其他项目工作树和独立开发目录的引用|每日入口从 init-or-check 读取不同原单，单次扫描，显式回收后重跑安全|每日入口保留在最终 lsof 检查时被深层引用的工作树|每日入口保留在最终 git 检查时被深层引用的工作树|每日入口识别主仓 init-or-check 默认创建的工作树，锁和心跳释放后回收)$'
  node --test --test-skip-pattern "$process_cases" scripts/dev/__tests__/accepted-worktree.test.mjs || exit 1
  node --test scripts/dev/__tests__/scoped-process-fixture.test.mjs || exit 1
  echo -e "${GREEN}${BOLD}✅ 受限工作树测试准备检查通过；完整测试由必需 CI 验证${RESET}\n"
  exit 0
fi

PASS=true

# 直接使用真实命令的退出状态；缺脚本、缺工具和异常均不能放行。
run_preflight() {
  local directory="$1"
  shift
  echo -e "${BOLD}▶ ${directory}：$*${RESET}"
  if (cd "$REPO_ROOT/$directory" && \
      PATH="$REPO_ROOT/$directory/node_modules/.bin:$REPO_ROOT/node_modules/.bin:$PATH" "$@"); then
    echo -e "  ${GREEN}✅ 准备检查通过${RESET}\n"
  else
    local check_exit=$?
    echo -e "  ${RED}❌ 准备检查失败（exit=${check_exit}）${RESET}\n"
    PASS=false
  fi
}

tests=()
full=false
isolated=true
brain=false
dashboard=false
quickcheck=false
select_test() {
  local test_path="scripts/ci/__tests__/$1.test.mjs"
  if [[ ! -f "$test_path" || -L "$test_path" ]]; then full=true; return; fi
  local selected
  for selected in "${tests[@]-}"; do
    [[ "$selected" != "$test_path" ]] || return 0
  done
  tests+=("$test_path")
}

while IFS= read -r path; do
  case "$path" in
    */package-lock.json|*/npm-shrinkwrap.json) full=true ;;
  esac
  case "$path" in
    scripts/brain-image-retention/archive.py|scripts/ci/__tests__/fixtures/docker-attestation.tar.gz|scripts/ci/__tests__/basic-brain-archive-host.test.mjs)
      select_test basic-brain-archive-host ;;
    packages/workflows/n8n/archive/*|scripts/dev/__tests__/*/*) full=true ;;
    packages/workflows/n8n/*.json|packages/workflows/workflow-registry.json|packages/workflows/scripts/export-from-n8n.sh|scripts/ci/__tests__/basic-n8n-retirement.test.mjs)
      select_test basic-n8n-retirement ;;
    packages/workflows/scripts/compare-test.sh)
      if [[ -e "$path" || -L "$path" ]]; then full=true; else select_test basic-n8n-retirement; fi ;;
    packages/workflows/scripts/health-check.sh|scripts/ci/__tests__/basic-workflow-health.test.mjs)
      select_test basic-workflow-health ;;
    scripts/quickcheck.sh|scripts/lib/quickcheck-lock.sh|scripts/lib/quickcheck-deps.mjs|scripts/dev/__tests__/quickcheck-*.test.ts)
      quickcheck=true ;;
    scripts/ci/brain-deploy-preflight.mjs|scripts/ci/run-brain-deploy.sh)
      isolated=false
      select_test basic-brain-deploy-preflight
      select_test basic-brain-deploy-certification
      select_test basic-brain-deploy-routing
      select_test basic-brain-auto-deploy ;;
    scripts/ci/__tests__/*/*) full=true ;;
    scripts/ci/__tests__/basic-*.test.mjs|scripts/ci/__tests__/brain-source-only-deploy.test.mjs|scripts/ci/__tests__/run-basic-check.test.mjs)
      isolated=false
      name=${path##*/}
      select_test "${name%.test.mjs}" ;;
    packages/brain/*) brain=true ;;
    apps/api/*|apps/dashboard/*) dashboard=true ;;
    scripts/*|.github/*) full=true ;;
    *.md) ;;
    *) full=true ;;
  esac
done <<< "$CHANGED_FILES"

(
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE NODE_PATH
  if { $full || $brain || $dashboard || $quickcheck || ! $isolated; } &&
     { [[ -f package.json && -f package-lock.json ]] || git cat-file -e "$BASE_REF:package-lock.json" 2>/dev/null; }; then
    [[ -f package.json && -f package-lock.json ]] || { echo '[QuickCheck] 缺少依赖清单或锁文件' >&2; exit 1; }
    scratch=$(mktemp -d "${TMPDIR:-/tmp}/quickcheck.XXXXXXXX") || exit 1
    trap 'rm -rf -- "$scratch"' EXIT
    trap 'exit 1' INT TERM
    REPO_ROOT=$(node scripts/lib/quickcheck-deps.mjs "$scratch" "$_GIT_DIR" "$_GIT_COMMON" "$BASE_REF") || exit 1
    export MANUAL_UI_REPORT="${MANUAL_UI_REPORT:-$scratch/playwright.json}"
    export MANUAL_UI_OUTPUT="${MANUAL_UI_OUTPUT:-$scratch/artifacts}"
  fi
  if $dashboard; then run_preflight apps/dashboard npm run build; fi
  if $full; then
    run_preflight . node scripts/ci/run-basic-check.mjs scripts
  else
    if $brain; then run_preflight packages/brain npm run lint; fi
    if $quickcheck; then
      run_preflight . npx --no-install vitest run --config scripts/dev/vitest.config.mjs scripts/dev/__tests__/quickcheck
    fi
    if (( ${#tests[@]} )); then run_preflight . node --test "${tests[@]}"; fi
  fi
  [[ "$PASS" == true ]]
) || PASS=false

END_TIME=$(date +%s)
echo -e "${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
if [[ "$PASS" == true ]]; then
  echo -e "${GREEN}${BOLD}✅ 本地准备检查通过（耗时 $((END_TIME - START_TIME))s，未运行完整单测）${RESET}"
else
  echo -e "${RED}${BOLD}❌ QuickCheck 失败 — push 被阻止${RESET}"
  echo -e "${YELLOW}   请修复错误后重新 push${RESET}"
fi
echo -e "${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n"

[[ "$PASS" == true ]] && exit 0 || exit 1
