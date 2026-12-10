#!/usr/bin/env bash
# 从 Brain 读取原任务，按固定开发技能执行。已有 PR 的受管任务
# 在重启时校验同仓、同分支和完整提交，再由 Watchdog 接力。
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
    echo "  --task-id  Brain Task ID（用于从 Brain 读取 PRD）" >&2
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

prepare_coding_skill() (
    local source_root="$REPO_ROOT/.skills-source"
    [[ -f "$REPO_ROOT/.skills-source.json" && -f "$REPO_ROOT/scripts/ensure-skills-source.sh" ]] || exit 1
    mkdir -p "$source_root" || exit 1
    {
        flock -x 200 || exit 1
        bash "$REPO_ROOT/scripts/ensure-skills-source.sh" "$REPO_ROOT" || exit 1
        [[ -s "$DEV_SKILL_PATH" ]]
    } 200>"$source_root/.runner-install.lock"
)

if [[ "$SKILL" == dev && -n "$TASK_ID" && "$DRY_RUN" == false ]]; then
    if ! prepare_coding_skill; then
        echo "coding_skill_source_unavailable: 固定版本的开发 Skill 未通过安装与校验" >&2
        exit 1
    fi
fi

# CODEX_HOMES 优先：冒号分隔的多账号路径
# 未设置时降级到单一 CODEX_HOME（向后兼容）
# Phase 7.3: bash 3.2 set -u compat — CODEX_HOMES 为空字符串时 read -ra 会清空数组，
# 后续 ${CODEX_ACCOUNT_LIST[0]} 会炸。空字符串降级到单账号模式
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

# 当前账号索引（从 0 开始）
CURRENT_ACCOUNT_IDX=0
export CODEX_HOME="${CODEX_ACCOUNT_LIST[0]}"

# 在 US 侧（有 Brain）预拉 PRD，避免 Codex 在 M4 侧尝试访问 localhost:5221
PRD_TITLE=""
PRD_CONTENT=""
TASK_SNAPSHOT=""

read_task() {
    curl -fsS --max-time 5 "${BRAIN_API_URL}/api/brain/tasks/$TASK_ID" 2>/dev/null
}

fetch_task_prd() {
    local task_id="$1"
    local api_url="$2"

    if [[ -z "$task_id" ]]; then
        return 0
    fi

    echo "📋 从 Brain 预拉 PRD（task_id: ${task_id}）..."
    local response
    response=$(curl -fsS --max-time 10 "${api_url}/api/brain/tasks/${task_id}" 2>/dev/null || echo "")

    if [[ -z "$response" ]]; then
        echo "  ⚠️  Brain API 无响应（${api_url}），将使用 --task-id 方式（需要 Codex 侧有 Brain）" >&2
        return 1
    fi
    TASK_SNAPSHOT="$response"

    local title description
    title=$(echo "$response" | jq -r '.title // ""' 2>/dev/null || echo "")
    description=$(echo "$response" | jq -r '.description // ""' 2>/dev/null || echo "")

    if [[ -z "$description" ]]; then
        echo "  ⚠️  Task ${task_id} 没有 description 字段，无法注入 PRD" >&2
        return 1
    fi

    PRD_TITLE="$title"
    PRD_CONTENT=$(jq -r '.result.coding_pathway_prep_prd.prd // .description' <<< "$response")
    echo "  ✅ PRD 预拉成功（标题: ${title:-（无）}，内容长度: ${#description} 字符）"
    return 0
}

if [[ -n "$TASK_ID" ]]; then
    fetch_task_prd "$TASK_ID" "$BRAIN_API_URL" || true
fi

if [[ ! -x "$CODEX_BIN" && "$DRY_RUN" == "false" ]]; then
    echo "❌ Codex CLI 不存在或不可执行: ${CODEX_BIN:-codex}" >&2
    echo "  请安装 Codex CLI: brew install codex" >&2
    exit 1
fi

CODEX_SESSION_ID="CODEX_${TASK_ID:-$(date +%s)}"

DEV_MODE_FILE="$PROJECT_ROOT/.dev-mode.${BRANCH}"
DEV_LOCK_FILE="$PROJECT_ROOT/.dev-lock.${BRANCH}"

if [[ ! -f "$DEV_MODE_FILE" ]]; then
    # flock 保护：多实例并发启动时，只有第一个实例初始化，其余等待后发现文件已存在则跳过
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
            cp "$DEV_MODE_FILE" "$DEV_LOCK_FILE"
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
        echo '这是已派发的开发任务。按统一开发 Skill 进入 Poteto Coding Pathway，读回原任务 coding_pathway_selection。首次执行写入所选 PLAY；恢复时沿用已登记的 PLAY 和版本。以 BRAIN_API_URL 访问原任务。'
        echo '如果原始需求明确要求在根目录 AGENTS.md、CONTRIBUTING.md 或 README.md 新增一个确定的普通 Markdown 标题，且该验收项未被原需求逐字指定，可将这条合并前验收冻结为「独立验收：README.md 新增可见标题「标题原文」」格式。用真实文件名和标题，保留其余验收项。该项由独立端用固定模板验证基线缺失、候选出现。'
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_REGISTERED_BASE_REF:-}" && "${POTETO_REGISTERED_BASE_SHA:-}" =~ ^[a-f0-9]{40}$ ]]; then
            printf '原单分支已在独立产品 checkout 中从 %s（%s）创建。按原单开发与验证，PR 目标为该默认分支。开发、验收与交付使用本发布版的固定技能。登记候选后由原负责人持续 Babysit。Brain 对此候选自动启动独立验收。交付前读回原任务同一基线、候选、运行的 registered_coding_qa_verified，核对 CI、评审和最新主干，再按 Shipping 合并、结单、回收本任务分支。\n' "$POTETO_REGISTERED_BASE_REF" "$POTETO_REGISTERED_BASE_SHA"
        fi
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && "${POTETO_TOONFLOW_MANAGED_BASE:-}" =~ ^[a-f0-9]{40}$ ]]; then
            printf 'Toonflow 原单的固定 master 基线为 %s。以该提交创建原分支，PR 目标为 master。候选登记后须核对当前完整 HEAD 的独立签名，再按原单结单。
' "$POTETO_TOONFLOW_MANAGED_BASE"
        fi
        if [[ -n "${POTETO_TOONFLOW_SHIPPING_RUN_ROOT:-}" ]]; then
            cat <<'PREPARATION'
先 GET $BRAIN_API_URL/api/brain/tasks/$TASK_ID，读取原单 description、claimed_by、payload.current_run_id 和已有 PrepPRD。按冻结的 PLAY 和 DoD 梳理目标、改动范围、约束和可验证的验收；能从仓库和原单核实的内容直接核实。只有会实质改变结果且无法从已有资料确定的取舍才发起澄清。需求清楚时直接继续。
开始改代码前 PATCH 同一个地址，Content-Type: application/json，只写 {"result":{"coding_pathway_prep_prd":{"schema_version":1,"task_id":"原任务 id","actor":"当前 claimed_by","run_id":"当前 payload.current_run_id","prd":"写明目标、范围、约束和可验证的验收","next_steps":[]}}}。随后 GET 读回原单确认。已有 PrepPRD 时沿用。
仅在原需求明确要求登记下一棒或后续任务时，按授权内容在 next_steps 记录可直接执行的复核工作，格式为 {"kind":"dispatch_headless","title":"具体复核标题","detail":"原需求授权的复核内容与交付物"}。如果用户要求复核 CONTRIBUTING.md 中的仓库内章节链接并交报告，在该下一棒对象额外写 "link_review":{"labels":["链接的可见标题"]}，只列原需求要求核对的标题，最多 12 项。普通验收仍走本单 DoD。交付原 PR 前再次读回 PrepPRD 和下一棒，Brain 合并后负责登记子任务。
PREPARATION
        fi
        if [[ -n "$SHIPPING_RUN_ROOT" ]]; then
            if [[ "$SHIPPING_REPO" == perfectuser21/zenithjoy-workspace ]]; then
                echo '先按 Babysit drive 核对指定候选的当前 HEAD 和审查。确认 MERGE_READY、原单和交付范围后，由你决定是否请求受保护合并。'
            fi
            printf '仅在你明确交付此候选且已读回原单阶段凭证时，结束当前 Codex 轮次。最终消息只写 JSON：{"action":"request_merge","task_id":"%s","run_id":"%s","repo":"%s","pr":PR编号,"head":"完整候选HEAD","base":"%s"}。由宿主读回原 PR 状态并保留待验收项目。本轮不等待合并。\n' \
                "$TASK_ID" "${SHIPPING_RUN_ROOT##*/}" "$SHIPPING_REPO" "$SHIPPING_BASE"
        fi
        if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_WORKSPACE_HANDOFF_RUN:-}" ]]; then
            echo '这是 Workspace 受管首轮。登记候选后跟进 CI，只在可信 L3 的 Dashboard Lint/Typecheck 或 API Typecheck 真实失败时保留原候选并结束会话，由宿主交给可信失败续跑；其余结果继续现有 watchdog。'
        fi
    fi
}

confirm_coding_terminal() {
    [[ "$SKILL" == dev && -n "$TASK_ID" ]] || return 1
    jq -ers --arg id "$TASK_ID" '
      select(length == 1) | .[0] |
      select(.id == $id and ((.status | IN("blocked", "cancelled")) or (
        (.status | IN("completed", "completed_no_pr"))
        and (.result.coding_pathway_selection as $play
        | .result.coding_pathway_verification as $proof
        | $proof.task_id == $id and $proof.verdict == "pass"
          and ($play.playbook | type == "string" and length > 0)
          and ($play.source_revision | type == "string" and test("^[a-f0-9]{40}$"))
          and $proof.playbook == $play.playbook and $proof.source_revision == $play.source_revision)
      ))) | .status
    ' <<< "$TASK_SNAPSHOT"
}

managed_pr_context() {
    [[ "$SKILL" == dev && -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] || return 0
    jq -es --arg id "$TASK_ID" 'length == 1 and .[0].id == $id' <<< "$TASK_SNAPSHOT" >/dev/null || return 1
    local identity repository number url head origin state
    identity=$(jq -r --arg task "$TASK_ID" --arg branch "$BRANCH" '
      .result.ship_candidate as $c |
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
    origin=$(git -C "$PROJECT_ROOT" remote get-url origin) || return 1
    case "$origin" in
        "https://github.com/$repository"|"https://github.com/$repository.git"|"git@github.com:$repository.git") ;;
        *) return 1 ;;
    esac
    state=$(gh pr view "$number" --repo "$repository" --json number,url,state,headRefName,headRefOid,isCrossRepository |
        jq -er --argjson number "$number" --arg url "$url" --arg branch "$BRANCH" --arg head "$head" --arg requiredState "${1:-}" '
        select(.number == $number and .url == $url and .headRefName == $branch
          and .headRefOid == $head and .isCrossRepository == false and (.state | IN("OPEN","MERGED","CLOSED"))
          and ($requiredState == "" or .state == $requiredState)) | .state') || return 1
    if [[ "${2:-}" == state ]]; then
        printf '%s\n' "$state"
        return
    fi
    printf '恢复原 PR %s（HEAD %s，状态 %s）。保留原任务、Intent 和 DoD。OPEN 时从 engine-pr-watchdog 检查 CI 和评审，修复后更新同一 PR 的候选与证据。MERGED 或 CLOSED 时只做原 PR 的终态读回。不得另开 PR 或从头开发。\n' "$url" "$head" "$state"
}

workspace_source_failed() {
    local head run
    head=$(jq -er '.result.ship_candidate.head_sha' <<< "$TASK_SNAPSHOT") || return 1
    run=$(gh run list --repo perfectuser21/zenithjoy-workspace --workflow ci-l3-code.yml \
        --event pull_request --branch "$BRANCH" --commit "$head" --limit 1 \
        --json databaseId,headSha,headBranch,event,status,conclusion |
        jq -er --arg head "$head" --arg branch "$BRANCH" '
          select(length == 1) | .[0] | select(.headSha == $head and .headBranch == $branch
            and .event == "pull_request" and .status == "completed" and .conclusion == "failure") |
          .databaseId | select(type == "number" and . > 0 and . == floor)') || return 1
    gh run view "$run" --repo perfectuser21/zenithjoy-workspace --json databaseId,headSha,headBranch,event,status,conclusion,jobs |
        jq -e --argjson run "$run" --arg head "$head" --arg branch "$BRANCH" '
          .databaseId == $run and .headSha == $head and .headBranch == $branch and .event == "pull_request"
          and .status == "completed" and .conclusion == "failure" and any(.jobs[]; .name as $job |
            .status == "completed" and .conclusion == "failure" and any(.steps[];
              .status == "completed" and .conclusion == "failure" and (
                ($job == "Dashboard Lint, Typecheck and Build" and (.name | IN("Lint Dashboard", "Typecheck Dashboard")))
                or ($job == "API Lint and Typecheck" and .name == "Typecheck API")
              )))' >/dev/null
}

finish_workspace_handoff() {
    [[ "$SKILL" == dev && -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${POTETO_WORKSPACE_HANDOFF_RUN:-}" ]] || return 0
    jq -es --arg run "$POTETO_WORKSPACE_HANDOFF_RUN" --arg branch "$BRANCH" '
      length == 1 and (.[0] |
        .result.ship_candidate as $c |
        (.result.coding_pathway_stage_verification // .result.coding_pathway_verification) as $proof |
        .status == "in_progress" and .payload.current_run_id == $run and .payload.branch == $branch
        and .result.managed_ci_recovery == null and $c.repo == "perfectuser21/zenithjoy-workspace"
        and $c.pr_state == "OPEN" and $c.merged == false
        and ($c.actor | type == "string" and length > 0) and $c.actor == .claimed_by
        and $proof.task_id == .id and $proof.pr_url == $c.pr_url and $proof.head_sha == $c.head_sha
        and ($proof.evidence | type == "array" and length > 0))
    ' <<< "$TASK_SNAPSHOT" >/dev/null || return 0
    local candidate
    candidate=$(managed_pr_context OPEN) && [[ -n "$candidate" ]] || return 0
    workspace_source_failed || return 0
    echo 'Workspace 已验证当前候选的 L3 源码失败，保留原任务和工作树进入 CI 接力。'
    exit 0
}

read_managed_shipping_request() {
    local output="$1" declaration
    [[ -f "$output" && ! -L "$output" ]] || return 1
    declaration=$(head -c 1025 "$output") || return 1
    [[ "${#declaration}" -le 1024 ]] || return 1
    jq -ces --arg id "$TASK_ID" --arg branch "$BRANCH" \
        --arg run "${SHIPPING_RUN_ROOT##*/}" --arg base "$SHIPPING_BASE" \
        --arg repo "$SHIPPING_REPO" --arg base_ref "$SHIPPING_BASE_REF" --argjson task "$TASK_SNAPSHOT" '
        select(length == 1) | .[0] | . as $request |
        $task.result.ship_candidate as $candidate |
        ($task.result.coding_pathway_stage_verification // $task.result.coding_pathway_verification) as $phase |
        select((keys | join(",")) == "action,base,head,pr,repo,run_id,task_id"
          and .action == "request_merge" and .task_id == $id and .run_id == $run and .base == $base
          and .repo == $repo and .repo == $candidate.repo
          and .pr == $candidate.pr_number and .head == $candidate.head_sha
          and $task.id == $id and $task.status == "in_progress"
          and $task.payload.current_run_id == $run and $task.payload.branch == $branch
          and $task.payload.base_sha == $base
          and ($task.payload.base_ref == $base_ref
            or ($repo == "perfectuser21/zenithjoy-workspace" and $task.payload.base_ref == null))
          and $candidate.task_id == $id and $candidate.actor == $task.claimed_by
          and $candidate.pr_state == "OPEN" and $candidate.merged == false
          and $phase.task_id == $id and $phase.pr_url == $candidate.pr_url and $phase.head_sha == .head
          and ($phase.evidence | type == "array" and length > 0))
        | $request' <<< "$declaration" 2>/dev/null
}

record_managed_shipping() {
    local turn="$1" output="$2" declaration state step
    declaration=$(read_managed_shipping_request "$output") || return 0
    state=$(managed_pr_context OPEN state) && [[ "$state" == OPEN ]] || return 0
    (umask 077; printf '%s\n' "$declaration" > "$turn/approved.json") || return 1
    mv -f "$turn/approved.json" "$SHIPPING_RUN_ROOT/shipping-request.json" || return 1

    # Keep the original supervisor live while Brain obtains same-head independent QA.
    for ((step=0; step<120; step++)); do
        sleep 5
        TASK_SNAPSHOT=$(read_task || true)
        [[ -n "$TASK_SNAPSHOT" ]] || continue
        if ! read_managed_shipping_request "$output" >/dev/null; then break; fi
        if state=$(managed_pr_context "" state) && [[ "$state" == MERGED || "$state" == CLOSED ]]; then break; fi
    done
    rm -f "$SHIPPING_RUN_ROOT/shipping-request.json"
}

finish_verified_task() {
    local status
    if status=$(confirm_coding_terminal) && [[ -n "$status" ]]; then
        echo "Poteto 原任务终态已读回：$status"
        rm -f "$DEV_MODE_FILE" "$DEV_LOCK_FILE"
        exit 0
    fi
}

# ===== 构建完整 /dev 工作流 prompt（第一次调用）=====
build_comprehensive_prompt() {
    local branch="$1"
    local task_id="$2"
    local skill="$3"
    local project_root="$4"
    local prd_title="${5:-}"
    local prd_content="${6:-}"

    # 嵌入 PRD 时也保留正式任务标识，用于读取同一份 PLAY 和交接。
    local task_arg=""
    local prd_section=""
    if [[ -n "$task_id" ]]; then
        task_arg=" --task-id $task_id"
    fi
    if [[ -n "$prd_content" ]]; then
        prd_section="
任务 PRD（已从 Brain 预拉）:
标题: ${prd_title:-（无标题）}

---PRD 开始---
${prd_content}
---PRD 结束---
"
    elif [[ -n "$task_id" ]]; then
        prd_section="
注意: PRD 内容无法预拉，Codex 需从 Brain 读取（task_id: ${task_id}）。
"
    fi

    cat << PROMPT
你是 Cecelia 开发代理，请执行完整的 /$skill 工作流，直到 PR 合并为止。

任务信息:
- Task ID: ${task_id:-N/A}
- 目标分支: $branch
- 项目根目录: $project_root
- 工作目录: $project_root
${prd_section}
执行完整 /$skill 工作流（必须完成所有步骤才能停止）:

/$skill${task_arg}
$(coding_pathway_context "$skill" "$task_id")

重要规则:
1. 必须从头执行到 PR 合并才能停止，不允许中途退出
2. 在任务授权范围内处理可恢复错误
3. 所有命令在 $project_root 目录下执行
4. git 操作使用 origin 远端，分支名为 $branch
5. 已提供的 PRD 直接使用，任务状态和验收证据以原任务读回为准
PROMPT
}

build_resume_prompt() {
    local branch="$1"
    local task_id="$2"
    local skill="$3"
    local project_root="$4"
    local current_reason="$5"
    local current_action="$6"
    local retry_num="$7"
    local prd_title="${8:-}"
    local prd_content="${9:-}"

    local entry="/$skill"
    local prd_section=""
    if [[ -n "$task_id" ]]; then entry="$entry --task-id $task_id"; fi
    if [[ "$KNOWN_PR" == true ]]; then entry='沿用原任务执行者，不重新认领原单。'; fi
    if [[ -n "$prd_content" ]]; then
        prd_section="
任务 PRD（已预拉，直接使用）:
标题: ${prd_title:-（无标题）}

---PRD 开始---
${prd_content}
---PRD 结束---
"
    fi

    cat << PROMPT
你是 Cecelia 开发代理，正在恢复上一次中断的 /$skill 工作流（第 $retry_num 次恢复）。

当前状态: $current_reason
需要执行: $current_action

任务信息:
- Task ID: ${task_id:-N/A}
- 目标分支: $branch
- 项目根目录: $project_root
${prd_section}
请从当前状态继续，核验原任务和 PR 的真实终态:

$entry
$(coding_pathway_context "$skill" "$task_id")

重要规则:
1. 不要重复已完成的步骤，直接从当前状态继续
2. 按原任务授权跟进 PR，已关闭的 PR 交 Watchdog 核实终态
3. 在任务授权范围内处理可恢复错误
4. 所有命令在 $project_root 目录下执行
5. 当前未完成原因: $current_reason
6. 已提供的 PRD 直接使用，任务状态和验收证据以原任务读回为准
PROMPT
}

# ===== 账号切换函数（v2.3.0）=====
# 返回 0：切换成功；返回 1：所有账号已耗尽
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

echo "🚀 Codex Runner v2.5.0 启动"
echo "   分支: $BRANCH"
echo "   Task: ${TASK_ID:-（无）}"
echo "   Skill: $SKILL"
echo "   MaxRetries: $CODEX_MAX_RETRIES"
echo "   ProjectRoot: $PROJECT_ROOT"
echo "   账号数: ${#CODEX_ACCOUNT_LIST[@]}"
echo "   当前账号: $CODEX_HOME"
echo "   DryRun: $DRY_RUN"
echo "   BrainAPI: $BRAIN_API_URL"
echo "   PRD 预拉: $([ -n "$PRD_CONTENT" ] && echo "✅ 成功（${#PRD_CONTENT} 字符）" || echo "❌ 未拉取（将降级到 --task-id）")"
echo ""

RETRY_COUNT=0
KNOWN_PR=false
if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]]; then
    finish_verified_task
    finish_workspace_handoff
fi

while true; do
    RETRY_COUNT=$((RETRY_COUNT + 1))

    if [[ $RETRY_COUNT -gt $CODEX_MAX_RETRIES ]]; then
        echo "❌ 超过最大重试次数 ($CODEX_MAX_RETRIES)，任务失败" >&2

        if [[ -n "$TASK_ID" ]]; then
            curl -s -X PATCH "${BRAIN_API_URL}/api/brain/tasks/${TASK_ID}" \
                -H "Content-Type: application/json" \
                -d "{\"status\":\"failed\",\"error\":\"Codex runner 超过最大重试次数 $CODEX_MAX_RETRIES\"}" \
                --max-time 5 2>/dev/null || true
        fi

        rm -f "$DEV_MODE_FILE" "$DEV_LOCK_FILE"
        exit 1
    fi

    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  [Codex Runner: 第 $RETRY_COUNT/$CODEX_MAX_RETRIES 轮 | 账号 $((CURRENT_ACCOUNT_IDX+1))/${#CODEX_ACCOUNT_LIST[@]}]"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    DEVLOOP_REASON=""
    DEVLOOP_ACTION=""
    echo ""

    if ! DEVLOOP_ACTION=$(managed_pr_context) ||
        [[ "$KNOWN_PR" == true && -z "$DEVLOOP_ACTION" ]]; then
        echo 'coding_pr_resume_unconfirmed: 原任务候选与 GitHub PR 身份无法确认' >&2
        exit 1
    fi
    if [[ -n "$DEVLOOP_ACTION" ]]; then
        KNOWN_PR=true
        CODEX_PROMPT="$(build_resume_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT" \
            '已登记交付候选' "$DEVLOOP_ACTION" "$RETRY_COUNT" "$PRD_TITLE" "$PRD_CONTENT")"
    elif [[ $RETRY_COUNT -eq 1 ]]; then
        # 第一次：完整工作流 prompt（含预拉的 PRD 内容）
        CODEX_PROMPT="$(build_comprehensive_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT" \
            "$PRD_TITLE" "$PRD_CONTENT")"
        echo "  [第一次调用：发送完整工作流 prompt$([ -n "$PRD_CONTENT" ] && echo "（含预拉 PRD）" || echo "（--task-id 降级模式）")]"
    else
        # 重试：带完整上下文的恢复 prompt（含预拉的 PRD 内容）
        CODEX_PROMPT="$(build_resume_prompt "$BRANCH" "$TASK_ID" "$SKILL" "$PROJECT_ROOT" \
            "$DEVLOOP_REASON" "$DEVLOOP_ACTION" "$RETRY_COUNT" "$PRD_TITLE" "$PRD_CONTENT")"
        echo "  [第 $RETRY_COUNT 次恢复：发送带上下文的恢复 prompt$([ -n "$PRD_CONTENT" ] && echo "（含预拉 PRD）" || echo "")]"
    fi

    if [[ "$DRY_RUN" == "true" ]]; then
        echo "  [DRY-RUN] prompt（前 5 行）:"
        echo "$CODEX_PROMPT" | head -5
        echo "  ..."
        echo "  [DRY-RUN] 模拟完成，退出循环"
        break
    fi

    echo "  执行 Codex（模型: ${CODEX_MODEL}，权限: $([[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && echo '受管' || echo '原配置')）..."
    # 修复: 不用 --cwd（codex-bin 不支持此参数）
    # 修复: --sandbox danger-full-access（full-access 是无效值）
    # 修复: cd 到项目目录后执行，确保工作目录正确
    # v2.3.0: 捕获输出以检测 Quota exceeded 错误
    # v2.4.0: 通过 --model 指定模型，默认 gpt-5.4（避免 gpt-5.3-codex quota 问题）
    CODEX_OUTPUT=""
    CODEX_EXIT_CODE=0
    SHIPPING_TURN=""
    CODEX_TURN_ARGS=("${CODEX_PERMISSION_ARGS[@]}")
    if [[ -n "$SHIPPING_RUN_ROOT" ]]; then
        SHIPPING_TURN=$(mktemp -d "$SHIPPING_RUN_ROOT/.shipping-turn.XXXXXXXX")
        CODEX_TURN_ARGS+=(--output-last-message "$SHIPPING_TURN/final.json")
    fi
    CODEX_OUTPUT=$(cd "$PROJECT_ROOT" && CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec \
        --model "$CODEX_MODEL" \
        "${CODEX_TURN_ARGS[@]}" \
        "$CODEX_PROMPT" 2>&1) || CODEX_EXIT_CODE=$?

    # 受管 GitHub 授权不出现在日志中，即使子进程意外打印了值。
    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" && -n "${GH_TOKEN:-}" ]]; then
        CODEX_OUTPUT="${CODEX_OUTPUT//"${GH_TOKEN}"/[redacted]}"
    fi
    echo "$CODEX_OUTPUT"

    if [[ "$SKILL" == dev && -n "$TASK_ID" ]]; then
        TASK_SNAPSHOT=$(read_task || true)
    fi
    if [[ -n "$SHIPPING_TURN" ]]; then
        if [[ "$CODEX_EXIT_CODE" -eq 0 ]]; then
            record_managed_shipping "$SHIPPING_TURN" "$SHIPPING_TURN/final.json"
        fi
        rm -f "$SHIPPING_TURN/final.json"
        rmdir "$SHIPPING_TURN"
    fi
    finish_verified_task
    finish_workspace_handoff

    if [[ -n "${CODEX_MANAGED_ARGS_FILE:-}" ]] && grep -qiE         'model (is not supported|not found)|failed to authenticate' <<< "$CODEX_OUTPUT"; then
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
            # 所有账号耗尽：等待 60s 后重置账号列表重试（v2.5.0）
            echo "  🔁 所有账号耗尽，等待 60s 后重置账号列表重试（rate limit 窗口恢复）"
            sleep 60
            CURRENT_ACCOUNT_IDX=0
            export CODEX_HOME="${CODEX_ACCOUNT_LIST[0]}"
            RETRY_COUNT=$((RETRY_COUNT - 1))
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
