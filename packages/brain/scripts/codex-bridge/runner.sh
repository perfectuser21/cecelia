#!/usr/bin/env bash
# 从 Brain 读取原任务，按固定开发技能执行。
# 用法：runner.sh --branch <branch> [--task-id <id>] [--skill <skill>] [--dry-run]
set -euo pipefail
BRANCH=""
TASK_ID=""
DRY_RUN=false
SKILL="dev"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --branch) BRANCH="$2"; shift 2 ;;
        --task-id) TASK_ID="$2"; shift 2 ;;
        --skill) SKILL="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        *) echo "未知参数: $1" >&2; exit 1 ;;
    esac
done
if [[ -z "$BRANCH" && -z "$TASK_ID" ]]; then
    echo "用法: $0 --branch <branch> [--task-id <id>] [--skill <skill>] [--dry-run]" >&2
    echo "  --branch   功能分支名（如 cp-03131205-xxx-cx）" >&2
    echo "  --task-id  Brain Task ID（用于从 Brain 读取原始需求和历史记录）" >&2
    echo "  --skill    执行的 Skill（默认 dev）" >&2
    echo "  --dry-run  不实际调用 codex-bin，只打印会执行的命令" >&2
    exit 1
fi
if [[ -z "${CODEX_BIN:-}" ]]; then
    if [[ -x /opt/homebrew/bin/codex-bin ]]; then
        CODEX_BIN=/opt/homebrew/bin/codex-bin
    else
        CODEX_BIN="$(command -v codex || true)"
    fi
fi
CODEX_MODEL="${CODEX_MODEL:-gpt-5.4}"
CODEX_REASONING_EFFORT="${CODEX_REASONING_EFFORT:-medium}"
if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && [[ ! "$CODEX_REASONING_EFFORT" =~ ^(medium|high|xhigh)$ ]]; then
    echo "coding_managed_reasoning_invalid" >&2
    exit 1
fi
CODEX_PERMISSION_ARGS=(--sandbox danger-full-access)
if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
    if ! managed_args=$(jq -er '
      if type == "array" and length >= 4 and length <= 16 and length % 2 == 0 and
         all(.[]; type == "string" and length > 0 and (test("[[:cntrl:]]") | not))
      then
        [range(0; length; 2) as $i | select(.[$i] == "-c") | .[$i+1] | split("=")[0]] as $keys |
        if ($keys | length) == (length / 2) and ($keys | unique | length) == ($keys | length)
           and all($keys[]; IN("forced_login_method","cli_auth_credentials_store","model_provider","default_permissions","permissions","shell_environment_policy"))
           and ($keys | index("default_permissions") != null) and ($keys | index("permissions") != null)
        then .[] else error("invalid permission file") end
      else error("invalid permission file") end' "$CODEX_MANAGED_ARGS_FILE" 2>/dev/null); then
        echo "coding_managed_permission_unavailable" >&2
        exit 1
    fi
    CODEX_PERMISSION_ARGS=()
    while IFS= read -r argument; do CODEX_PERMISSION_ARGS+=("$argument"); done <<< "$managed_args"
fi
CODEX_MAX_RETRIES="${CODEX_MAX_RETRIES:-10}"
BRAIN_API_URL="${BRAIN_API_URL:-http://localhost:5221}"
export CECELIA_HEADLESS=true
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
PROJECT_ROOT="${CODEX_PROJECT_ROOT:-$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || echo "$REPO_ROOT")}"
DEV_SKILL_PATH="$REPO_ROOT/.claude/skills/dev/SKILL.md"
if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false ]]; then
    if [[ ! -f "$SCRIPT_DIR/coding-skill.sh" ]] || ! source "$SCRIPT_DIR/coding-skill.sh" || ! prepare_coding_skill; then
        echo "coding_skill_source_unavailable: 固定版本的开发 Skill 未通过安装与校验" >&2
        exit 1
    fi
fi
CODEX_ACCOUNT_LIST=()
if [[ -n "${CODEX_HOMES:-}" ]]; then
    IFS=':' read -ra CODEX_ACCOUNT_LIST <<< "$CODEX_HOMES"
fi
if [[ ${#CODEX_ACCOUNT_LIST[@]} -eq 0 ]]; then
    CODEX_ACCOUNT_LIST=("${CODEX_HOME:-$HOME/.codex}")
    echo "🔑 单账号模式（向后兼容）: ${CODEX_ACCOUNT_LIST[0]}"
else
    echo "🔑 多账号模式：${#CODEX_ACCOUNT_LIST[@]} 个账号"
    for i in "${!CODEX_ACCOUNT_LIST[@]}"; do
        echo "   账号 $((i+1)): ${CODEX_ACCOUNT_LIST[$i]}"
    done
fi
CURRENT_ACCOUNT_IDX=0
export CODEX_HOME="${CODEX_ACCOUNT_LIST[0]}"
TASK_SNAPSHOT=""
read_task() {
    local -a flags=(-fsS --max-time "${1:-5}")
    if [[ -n "${POTETO_EXPECTED_RUN:-$BOUND_RUN}" ]]; then
        flags+=(--retry 2 --retry-connrefused --retry-max-time 15)
    fi
    curl "${flags[@]}" "${BRAIN_API_URL}/api/brain/tasks/$TASK_ID" 2>/dev/null
}
BOUND_RUN=""
BOUND_OWNER=""
BOUND_CLAIM="{}"
if [[ -n "$TASK_ID" ]]; then
    TASK_SNAPSHOT=$(read_task 10 || true)
    if [[ "$SKILL" == dev && "$DRY_RUN" == false ]]; then
        if [[ -n "${POTETO_EXPECTED_RUN:-}" ]]; then
            BOUND_RUN="$POTETO_EXPECTED_RUN"
            BOUND_OWNER="${POTETO_EXPECTED_OWNER?}"
        else
            BOUND_RUN=$(jq -r '.payload.current_run_id // empty' <<< "$TASK_SNAPSHOT" 2>/dev/null || true)
            BOUND_OWNER=$(jq -r '.claimed_by // empty' <<< "$TASK_SNAPSHOT" 2>/dev/null || true)
        fi
    fi
fi

task_materials() {
    [[ -n "$TASK_ID" ]] || return 0
    jq -er '
        def text: strings | select(test("[^[:space:]]"));
        [
            ("标题：" + (.title | text)),
            ("原始需求：" + (.description | text)),
            ("原单验收项（不扩大授权）：" + (.result.coding_pathway_selection.acceptance? | arrays | .[] | text))
        ] | select(length > 0) | join("\n")
    ' <<< "$TASK_SNAPSHOT" 2>/dev/null || echo '任务材料未取到，请从 Brain 读回原单。'
}

if [[ ! -x "$CODEX_BIN" && "$DRY_RUN" == "false" ]]; then
    echo "❌ Codex CLI 不存在或不可执行: ${CODEX_BIN:-codex}" >&2
    echo "  请安装 Codex CLI: brew install codex" >&2
    exit 1
fi

CODEX_SESSION_ID="CODEX_${TASK_ID:-$(date +%s)}"

DEV_MODE_FILE="$PROJECT_ROOT/.dev-mode.${BRANCH}"
DEV_LOCK_FILE="$PROJECT_ROOT/.dev-lock.${BRANCH}"

clear_runner_marker() {
    local file
    for file in "$DEV_LOCK_FILE" "$DEV_MODE_FILE"; do
        if grep -Fxq "session_id: $CODEX_SESSION_ID" "$file" 2>/dev/null; then rm -f "$file"; fi
    done
}
confirm_coding_terminal() {
    [[ "$SKILL" == dev && -n "$TASK_ID" ]] || return 1
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      const [, source, taskId] = process.argv;
      const { codingPathwayReadbackTerminalStatus } = await import(pathToFileURL(source));
      const status = codingPathwayReadbackTerminalStatus(JSON.parse(readFileSync(0, "utf8")), taskId);
      if (status) console.log(status);
      else process.exitCode = 1;
    ' "$SCRIPT_DIR/../../src/lib/coding-pathway-completion.js" "$TASK_ID" <<< "$TASK_SNAPSHOT"
}

finish_verified_task() {
    local status
    if [[ -n "$TASK_SNAPSHOT" ]] && status=$(confirm_coding_terminal) && [[ -n "$status" ]]; then
        echo "Poteto 原任务终态已读回：$status"
        [[ "${1:-}" == preserve ]] || clear_runner_marker
        exit 0
    fi
}

if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false && -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_EXPECTED_RUN:-}" ]]; then
    finish_verified_task preserve
    require_runner_binding
    export MANAGED_RESUME_TASK_SNAPSHOT="$TASK_SNAPSHOT"
    MANAGED_RESUME_REVIEW=$(source "$SCRIPT_DIR/managed-usage.sh" --workspace-restore) || exit 1
    if [[ "$MANAGED_RESUME_REVIEW" == PRv2:* ]]; then MANAGED_RESUME_PR=${MANAGED_RESUME_REVIEW#PRv2:}; MANAGED_RESUME_REVIEW=$(jq -er '.review' <<< "$MANAGED_RESUME_PR"); [[ "$(jq -r '.repo' <<< "$MANAGED_RESUME_PR")" != perfectuser21/cecelia ]] || MANAGED_CECELIA_RESUME=true; fi
    unset MANAGED_RESUME_TASK_SNAPSHOT
fi

if [[ ! -f "$DEV_MODE_FILE" ]]; then
    {
        flock -x 200
        if [[ ! -f "$DEV_MODE_FILE" ]]; then
            cat > "$DEV_MODE_FILE" <<EOF
dev
branch: $BRANCH
session_id: $CODEX_SESSION_ID
task_id: ${TASK_ID:-}
provider: codex
started: $(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)
retry_count: 0
EOF
            if [[ ! -e "$DEV_LOCK_FILE" && ! -L "$DEV_LOCK_FILE" ]]; then cp "$DEV_MODE_FILE" "$DEV_LOCK_FILE"; fi
            echo "✅ 初始化 .dev-mode 和 .dev-lock for branch: $BRANCH"
        else
            echo "ℹ️  .dev-mode 已由其他实例初始化，跳过"
        fi
    } 200>"$DEV_MODE_FILE.init.lock"
    rm -f "$DEV_MODE_FILE.init.lock" 2>/dev/null || true
fi

SHIPPING_REPO=""
SHIPPING_BASE_REF=""
SHIPPING_BASE=""
SHIPPING_RUN_ROOT=""
if [[ -n "${POTETO_TOONFLOW_SHIPPING_RUN_ROOT:-}" ]]; then
    SHIPPING_REPO=perfectuser21/zenithjoy-toonflow
    SHIPPING_BASE_REF=refs/heads/master
    SHIPPING_BASE="$POTETO_TOONFLOW_MANAGED_BASE"
    SHIPPING_RUN_ROOT="$POTETO_TOONFLOW_SHIPPING_RUN_ROOT"
elif [[ -n "${POTETO_WORKSPACE_SHIPPING_RUN_ROOT:-}" && "${POTETO_WORKSPACE_SHIPPING_BASE:-}" =~ ^[a-f0-9]{40}$ ]]; then
    SHIPPING_REPO=perfectuser21/zenithjoy-workspace
    SHIPPING_BASE_REF=refs/heads/main
    SHIPPING_BASE="$POTETO_WORKSPACE_SHIPPING_BASE"
    SHIPPING_RUN_ROOT="$POTETO_WORKSPACE_SHIPPING_RUN_ROOT"
fi

coding_pathway_context() {
    if [[ "$1" == dev && -n "$2" ]]; then
        printf '先读取本发布版的统一开发 Skill：%s\n' "$DEV_SKILL_PATH"
        echo '通过 /dev 读取固定版 P-Stack，由 Poteto Mode 选择研发方法。以 BRAIN_API_URL 读回原单和授权范围。'
        echo '首次登记 coding_pathway_selection.actor 必须原样使用原单 claimed_by，不得填 codex:<current_run_id>。领取者为空、与本次派工或已冻结的身份不一致时停止写入并报告。'
        echo '执行权和恢复由 dispatcher 持有，勿重新认领或启动本机监督者。'
        printf '每个子代理调用必须显式传入 model=%s、reasoning_effort=%s、fork_turns=none，不得依赖继承或回退。速度由宿主绑定，禁止在工具参数设置。\n' "$CODEX_MODEL" "$CODEX_REASONING_EFFORT"
        echo 'managed_delivery.lease_valid 仅表示交付恢复租约条件，不是运行执行权。自动派发可无租约；检查原单认领者、当前 run、停止请求和 execution_authority。observed_running 是当次运行观察，不是额外授权；blocked 或身份变化时停止写入。'
        echo '用户叫停、失权、授权不足或需产品决策时停机。'
        [[ "$DRY_RUN" == true ]] || coding_task_scope_context
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_REGISTERED_BASE_REF:-}" && "${POTETO_REGISTERED_BASE_SHA:-}" =~ ^[a-f0-9]{40}$ ]]; then
            printf '原单分支已在独立产品 checkout 中从 %s（%s）创建。PR 目标为该默认分支。\n' "$POTETO_REGISTERED_BASE_REF" "$POTETO_REGISTERED_BASE_SHA"
        fi
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && "${POTETO_TOONFLOW_MANAGED_BASE:-}" =~ ^[a-f0-9]{40}$ ]]; then
            printf 'Toonflow 原单的固定 master 基线为 %s。以该提交创建原分支，PR 目标为 master。沿用受保护交付入口。\n' "$POTETO_TOONFLOW_MANAGED_BASE"
        fi
        if [[ -n "${POTETO_TOONFLOW_SHIPPING_RUN_ROOT:-}" ]]; then
            node --input-type=module -e '
              import { readFileSync } from "node:fs";
              import { pathToFileURL } from "node:url";
              const { toonflowFollowUpRequest } = await import(pathToFileURL(process.argv[1]));
              const request = toonflowFollowUpRequest(JSON.parse(readFileSync(0, "utf8")));
              if (request === null) process.exit(0);
              console.log(`读回 $BRAIN_API_URL/api/brain/tasks/$TASK_ID，已有下一棒沿用，不重复写入。缺少时向同一地址 PATCH {"result":{"toonflow_follow_up":{"schema_version":1,"task_id":"原任务 id","actor":"当前 claimed_by","run_id":"当前 payload.current_run_id","next_steps":[{"kind":"dispatch_headless","title":"具体标题","detail":"原需求授权的内容与交付物"}]}}}，交付前读回确认。合并后由 Brain 登记子任务。`);
              const review = /复核|检查|验证|核对|审查|\b(?:review|check|verify|audit)\b/i;
              const denied = /(?:无需|不必|不要|禁止|请勿|不需要|不|勿|\b(?:not|never|no|without)\b)\s*$/i;
              const reviewLinks = request.split(/[,，]/u).some(clause => {
                if (!/CONTRIBUTING\.md|贡献指南/i.test(clause) || !/链接|\blinks?\b/i.test(clause)) return false;
                const actions = clause.split(review);
                return actions.length > 1 && !actions.slice(0, -1).some(prefix => denied.test(prefix));
              });
              if (reviewLinks) {
                console.log(`仅当下一棒明确要求复核 CONTRIBUTING.md 仓库内章节链接并交报告时，在下一棒对象加 "link_review":{"labels":["链接的可见标题"]}，只列原需求要求的标题，最多 12 项。`);
              }
            ' "$SCRIPT_DIR/../../src/lib/toonflow-preparation.js" <<< "$TASK_SNAPSHOT"
        fi
        if [[ -n "$SHIPPING_RUN_ROOT" ]]; then
            printf '受保护合并只能向宿主请求。按原版 Shipping 确认可合并且原单已授权时，用最终消息提交 JSON：{"action":"request_merge","task_id":"%s","run_id":"%s","repo":"%s","pr":PR编号,"head":"完整候选HEAD","base":"%s"}。由宿主读回原 PR 状态并保留待验收项目。\n' \
                "$TASK_ID" "${SHIPPING_RUN_ROOT##*/}" "$SHIPPING_REPO" "$SHIPPING_BASE"
        fi
    fi
}
managed_pr_context() {
    [[ "$SKILL" == dev && -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] || return 0
    jq -es --arg id "$TASK_ID" 'length == 1 and .[0].id == $id' <<< "$TASK_SNAPSHOT" >/dev/null || return 1
    local identity repository number url head origin state
    identity=$(jq -r --arg task "$TASK_ID" --arg branch "$BRANCH" --arg run "$BOUND_RUN" --argjson trusted "${MANAGED_RESUME_PR:-null}" '
      .result.ship_candidate as $saved |
      (if $trusted != null and $saved != null and ([$saved.task_id,$saved.repo,$saved.pr_number,$saved.pr_url] != [$trusted.task_id,$trusted.repo,$trusted.pr_number,$trusted.pr_url]) then error("候选身份不符") elif $trusted != null and $saved != null and $saved.head_sha != $trusted.head_sha and $saved.current_run_id != $run then $trusted else ($saved // $trusted) end) as $c |
      if $c == null then "" elif
        .id == $task and ($c.task_id == $task)
        and ((.payload.branch // $branch) == $branch)
        and (try ($c.repo | test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")) // false)
        and ($c.pr_number | type == "number" and . >= 1 and . <= 999999999 and . == floor)
        and ($c.pr_url == ("https://github.com/" + $c.repo + "/pull/" + ($c.pr_number | tostring)))
        and (try ($c.head_sha | test("^[a-f0-9]{40}$")) // false)
      then [$c.repo, $c.pr_number, $c.pr_url, $c.head_sha] | @tsv
      else error("候选身份无效") end' <<< "$TASK_SNAPSHOT") || return 1
    [[ -n "$identity" ]] || return 0
    IFS=$'\t' read -r repository number url head <<< "$identity"
    if [[ -n "${MANAGED_RESUME_PR:-}" && "$head" != "$(jq -r .head_sha <<< "$MANAGED_RESUME_PR")" ]]; then source "$SCRIPT_DIR/managed-usage.sh" --verify-pr-update "$repository" "$number" "$head" || return 1; [[ "$(git -C "$PROJECT_ROOT" rev-parse HEAD)" == "$head" ]] || return 1; fi
    origin=$(git -C "$PROJECT_ROOT" remote get-url origin) || return 1
    case "$origin" in
        "https://github.com/$repository"|"https://github.com/$repository.git"|"git@github.com:$repository.git") ;;
        *) return 1 ;;
    esac
    local pr
    pr=$(gh pr view "$number" --repo "$repository" --json number,url,state,headRefName,headRefOid,isCrossRepository 2>&1) || {
        if grep -Eq 'HTTP (502|503|504)([^0-9]|$)|TLS handshake timeout|connection (reset by peer|refused)' <<< "$pr"; then return 75; fi
        return 1
    }
    state=$(jq -er --argjson number "$number" --arg url "$url" --arg branch "$BRANCH" --arg head "$head" --arg requiredState "${1:-}" '
        select(.number == $number and .url == $url and .headRefName == $branch
          and .headRefOid == $head and .isCrossRepository == false and (.state | IN("OPEN","MERGED","CLOSED"))
          and ($requiredState == "" or .state == $requiredState)) | .state' <<< "$pr") || return 1
    if [[ "${2:-}" == state ]]; then
        printf '%s\n' "$state"
        return
    fi
    printf '恢复原 PR %s（HEAD %s，状态 %s）。保留原单与原候选的关联，勿重复开 PR。\n' "$url" "$head" "$state"
}

build_prompt() {
    local branch="$1" task_id="$2" skill="$3" project_root="$4"
    local entry="/$skill"
    if [[ -n "$task_id" ]]; then entry="$entry --task-id $task_id"; fi
    if [[ "$KNOWN_PR" == true ]]; then entry='沿用原任务执行者，不重新认领原单。'; fi
    if [[ -n "${7:-}" ]]; then
        printf '恢复上一次中断的 /%s（第 %s 次启动）。%s %s\n' "$skill" "$7" "$5" "$6"
    fi
    cat << PROMPT
$entry
- Task ID: ${task_id:-N/A}
- 目标分支: ${branch}（远端 origin）
- 工作目录: $project_root
$(task_materials)
${MANAGED_RESUME_REVIEW:-} ${MANAGED_PR_OBSERVATION_PROMPT:-} ${MANAGED_REVIEW_CONTEXT:-}
遵守原任务授权和目标仓库保护，任务状态和验收证据以原单读回为准。
$(coding_pathway_context "$skill" "$task_id")
PROMPT
}

switch_to_next_account() {
    CURRENT_ACCOUNT_IDX=$((CURRENT_ACCOUNT_IDX + 1))
    if [[ $CURRENT_ACCOUNT_IDX -ge ${#CODEX_ACCOUNT_LIST[@]} ]]; then
        echo "❌ 所有账号（${#CODEX_ACCOUNT_LIST[@]} 个）均已耗尽，任务失败" >&2
        return 1
    fi
    export CODEX_HOME="${CODEX_ACCOUNT_LIST[$CURRENT_ACCOUNT_IDX]}"
    echo "🔄 账号切换：切换到账号 $((CURRENT_ACCOUNT_IDX + 1))/${#CODEX_ACCOUNT_LIST[@]}（${CODEX_HOME}）"
    return 0
}

echo "🚀 Codex Runner: $SKILL $BRANCH ${TASK_ID:-（无）}"
echo "   ProjectRoot: $PROJECT_ROOT"

RETRY_COUNT=0
F1_SCOPE_FIXED=""
KNOWN_PR=false
BOUND_MODEL_SELECTION="${POTETO_EXPECTED_SELECTION:-}"
if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false ]]; then
    finish_verified_task
fi

while true; do
    if [[ $RETRY_COUNT -gt 0 && ( -n "${POTETO_EXPECTED_RUN:-}" || -z "${CODEX_MANAGED_ARGS_FILE:-}" && -n "$BOUND_RUN" ) ]]; then
        TASK_SNAPSHOT=$(read_task || true)
        finish_verified_task
    fi
    if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false ]]; then
        require_runner_binding
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_EXPECTED_RUN:-}" ]]; then
            selection=$(node -e '
              const {workerSelection}=require(process.argv[1]);
              const pick=workerSelection(JSON.parse(require("node:fs").readFileSync(0)).payload,process.argv[2]);
              process.stdout.write([pick.model,pick.effort,...(pick.service_tier?[pick.service_tier]:[])].join("\t"));
            ' "$SCRIPT_DIR/../fleet-worker/managed-coding-repositories.cjs" "$CODEX_REASONING_EFFORT" <<< "$TASK_SNAPSHOT") || { echo "coding_managed_model_selection_invalid" >&2; exit 1; }
            if [[ -n "$BOUND_MODEL_SELECTION" && "$selection" != "$BOUND_MODEL_SELECTION" ]]; then
                echo "coding_managed_model_selection_changed" >&2
                exit 1
            fi
            BOUND_MODEL_SELECTION="$selection"
            IFS=$'\t' read -r CODEX_MODEL CODEX_REASONING_EFFORT POTETO_SERVICE_TIER <<< "$selection"
            export CODEX_MODEL CODEX_REASONING_EFFORT POTETO_SERVICE_TIER
            if ! require_managed_model_hook; then
                echo "coding_managed_hook_unavailable" >&2
                exit 1
            fi
        fi
    fi
    RETRY_COUNT=$((RETRY_COUNT + 1))

    if [[ $RETRY_COUNT -gt $CODEX_MAX_RETRIES ]]; then
        echo "❌ 超过最大重试次数 ($CODEX_MAX_RETRIES)，任务失败" >&2

        if [[ -n "$TASK_ID" && -z "$BOUND_RUN$BOUND_OWNER" && -z "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
            curl -s -X PATCH "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}" \
                -H "Content-Type: application/json" \
                -d "{\"status\":\"failed\",\"error\":\"Codex runner 超过最大重试次数 $CODEX_MAX_RETRIES\"}" \
                --max-time 5 2>/dev/null || true
        fi

        clear_runner_marker
        exit 1
    fi

    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  [Codex Runner: 第 $RETRY_COUNT/$CODEX_MAX_RETRIES 轮 | 账号 $((CURRENT_ACCOUNT_IDX+1))/${#CODEX_ACCOUNT_LIST[@]}]"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    PR_CONTEXT=""
    if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false ]]; then
        recover_pr_context
    fi
    if [[ "$KNOWN_PR" == true && -z "$PR_CONTEXT" ]]; then
        echo 'coding_pr_resume_unconfirmed: 原任务候选与 GitHub PR 身份无法确认' >&2
        exit 1
    fi
    CODEX_TURN_ARGS=("${CODEX_PERMISSION_ARGS[@]}")
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
        [[ -z "${POTETO_EXPECTED_RUN:-}" ]] || CODEX_TURN_ARGS+=(-c "service_tier=\"${POTETO_SERVICE_TIER:-default}\"")
        CODEX_TURN_ARGS+=(-c "model_reasoning_effort=\"${CODEX_REASONING_EFFORT}\"")
    fi
    [[ "$DRY_RUN" == true || "$SKILL" != dev || -z "$TASK_ID" ]] || { prepare_f1_scope_policy && source "$SCRIPT_DIR/managed-usage.sh" --register-resume-candidate && prepare_managed_pr_observation; } || exit 1
    if [[ -n "$PR_CONTEXT" ]]; then
        KNOWN_PR=true
        CODEX_PROMPT="$(build_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT" \
            '已登记交付候选' "$PR_CONTEXT" "$RETRY_COUNT")"
    elif [[ $RETRY_COUNT -eq 1 ]]; then
        CODEX_PROMPT="$(build_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT")"
    else
        CODEX_PROMPT="$(build_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT" \
            '上轮未读回交付结果' "$PR_CONTEXT" "$RETRY_COUNT")"
    fi

    MANAGED_REVIEW_CONTEXT=""; if [[ "$DRY_RUN" == "true" ]]; then
        echo "  [DRY-RUN] prompt（前 5 行）:"
        echo "$CODEX_PROMPT" | head -5
        echo "  ..."
        echo "  [DRY-RUN] 模拟完成，退出循环"
        break
    fi
    echo "  执行 Codex（模型: ${CODEX_MODEL}，推理强度: ${CODEX_REASONING_EFFORT}，权限: $([[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && echo '受管' || echo '原配置')）..."
    CODEX_EXIT_CODE=0
    SHIPPING_TURN=""
    if [[ -n "$SHIPPING_RUN_ROOT" || "${MANAGED_CECELIA_RESUME:-}" == true ]]; then
        SHIPPING_TURN=$(mktemp -d "${SHIPPING_RUN_ROOT:-$(cd "$SCRIPT_DIR/../../../../.." && pwd -P)}/.shipping-turn.XXXXXXXX")
        CODEX_TURN_ARGS+=(--output-last-message "$SHIPPING_TURN/final.json")
    fi
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_EXPECTED_RUN:-}" ]]; then
        source "$SCRIPT_DIR/managed-usage.sh"
    else
        CODEX_OUTPUT=$(cd "$PROJECT_ROOT" && CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec \
            --model "$CODEX_MODEL" "${CODEX_TURN_ARGS[@]}" "$CODEX_PROMPT" 2>&1) || CODEX_EXIT_CODE=$?
    fi

    # 受管 GitHub 授权不出现在日志中，即使子进程意外打印了值。
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${GH_TOKEN:-}" ]]; then
        CODEX_OUTPUT="${CODEX_OUTPUT//"${GH_TOKEN}"/[redacted]}"
    fi
    echo "$CODEX_OUTPUT"

    if [[ "$SKILL" == dev && -n "$TASK_ID" ]]; then
        TASK_SNAPSHOT=$(read_task || true)
    fi
    if [[ -n "$BOUND_RUN" || -n "$BOUND_OWNER" ]]; then
        finish_verified_task
        require_runner_binding
    fi
    if [[ -n "$SHIPPING_TURN" ]]; then
        if [[ "$CODEX_EXIT_CODE" -eq 0 ]]; then
            if [[ "${MANAGED_CECELIA_RESUME:-}" == true ]]; then if [[ "$RETRY_COUNT" -ge "$CODEX_MAX_RETRIES" && "$(jq -r ' .action // empty' "$SHIPPING_TURN/final.json" 2>/dev/null)" == request_attach_review ]]; then echo managed_review_no_next_turn >&2; else verify_resume_clean_checkout "$(jq -r '.result.ship_candidate.head_sha' <<< "$TASK_SNAPSHOT")" "$(jq -r '.head_sha' <<< "$MANAGED_RESUME_PR")" && node "$SCRIPT_DIR/../coding-workflow/lib/codex-auth.mjs" --managed-pr-request "$SHIPPING_TURN/final.json" "$WORKTREE_BASE" "$BRAIN_API_URL" "$TASK_ID" "$BOUND_RUN" "$BOUND_OWNER" "$MANAGED_RESUME_PR" || true; fi; else record_managed_shipping "$SHIPPING_TURN" "$SHIPPING_TURN/final.json"; fi
        fi
        rm -f "$SHIPPING_TURN/final.json"
        if [[ -f "$SHIPPING_TURN/.review-attached" && ! -L "$SHIPPING_TURN/.review-attached" ]]; then MANAGED_REVIEW_CONTEXT='宿主已核验当前运行候选的独立报告已登记。请读回原单及待验项并按原版 Shipping 继续判断，不要重复提交同一报告。'; rm -f "$SHIPPING_TURN/.review-attached"; rmdir "$SHIPPING_TURN"; continue; fi; rmdir "$SHIPPING_TURN"
    fi
    finish_verified_task

    if [[ $CODEX_EXIT_CODE -eq 0 && "$SKILL" == dev && -n "$BOUND_RUN" && -n "$BOUND_OWNER" ]] &&
        jq -e --arg id "$TASK_ID" --arg run "$BOUND_RUN" --arg actor "$BOUND_OWNER" '
          . as $task | .result.coding_no_change_proposal as $p |
          $task.id == $id and $task.status == "in_progress" and $task.claimed_by == $actor
          and $task.payload.current_run_id == $run and $task.pr_url == null and $task.result.ship_candidate == null
          and ($task.payload.base_sha | type == "string" and test("^[a-f0-9]{40}$"))
          and $p.schema_version == "pstack-no-change-proposal/v1" and $p.task_id == $id
          and $p.run_id == $run and $p.actor == $actor and $p.base_sha == $task.payload.base_sha
          and $p.verdict == "review_requested" and ($p.evidence | type == "string" and length > 0)
        ' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1; then
        echo 'coding_no_change_review_pending: 已记录调查提议，停止重试并等待独立验收' >&2
        exit 1
    fi

    if [[ $CODEX_EXIT_CODE -eq 0 && "$SKILL" == dev && -n "$TASK_ID" ]]; then
        echo 'coding_delivery_unconfirmed: Codex 已退出，原单尚未确认交付，保留现场' >&2
        exit 1
    fi

    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && grep -qiE         'model (is not supported|not found)|model_not_in_accessible_catalog|failed to authenticate' <<< "$CODEX_OUTPUT"; then
        echo "coding_managed_model_or_account_unavailable" >&2
        exit 1
    fi

    if echo "$CODEX_OUTPUT" | grep -qi "Quota exceeded"; then
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
            echo "coding_managed_account_quota_exhausted" >&2
            exit 1
        fi
        echo ""
        echo "  ⚠️  检测到 Quota exceeded（账号 $((CURRENT_ACCOUNT_IDX+1)): ${CODEX_HOME}）"
        if switch_to_next_account; then
            echo "  ↩️  本轮不计入重试次数，等待 30s 后使用新账号（避免 rate limit）"
            RETRY_COUNT=$((RETRY_COUNT - 1))
            sleep 30
            continue
        else
            echo "  🔁 所有账号耗尽，等待 60s 后重置账号列表重试（rate limit 窗口恢复）"
            sleep 60
            CURRENT_ACCOUNT_IDX=0
            export CODEX_HOME="${CODEX_ACCOUNT_LIST[0]}"
            echo "  🔄 账号已重置为 账号 1/${#CODEX_ACCOUNT_LIST[@]}（${CODEX_HOME}）"
            continue
        fi
    fi

    if [[ $CODEX_EXIT_CODE -ne 0 ]]; then
        echo "  ⚠️  codex-bin exec 返回非零 (exit=$CODEX_EXIT_CODE)，继续检查完成条件..." >&2
    fi

    echo ""
    echo "  轮次 $RETRY_COUNT 完成，检查完成条件..."
    sleep 5
done

echo "✅ Codex Runner 完成（dry-run）"
