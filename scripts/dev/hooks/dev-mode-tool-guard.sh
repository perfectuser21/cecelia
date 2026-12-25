#!/usr/bin/env bash
set -uo pipefail

HOOK_INPUT=$(cat 2>/dev/null || echo '{}')

# 极简 JSON 提取（不依赖 jq）
parse_string_field() {
    local key="$1"
    echo "$HOOK_INPUT" | grep -oE "\"$key\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | sed -E "s/.*\"$key\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\1/" | head -1
}

TOOL_NAME=$(parse_string_field tool_name)
CWD=$(parse_string_field cwd)
[[ -z "$CWD" ]] && CWD="$PWD"
[[ ! -d "$CWD" ]] && exit 0

# receipt lock 属于精确 worktree，不能从共享主仓库读取。
WORKTREE_ROOT=$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || true)
[[ -z "$WORKTREE_ROOT" ]] && exit 0  # 不在 git → 放行
# 所有可能写仓的工具在动作前共用 Work Router receipt 安全闸。未知 Bash
# 命令按写入处理；只读诊断工具保持可用，便于修复失效凭证。
case "$TOOL_NAME" in
    Read|Grep|Glob|WebFetch|WebSearch|ScheduleWakeup) MUTATION_CAPABLE=false ;;
    *) MUTATION_CAPABLE=true ;;
esac
if [[ "$MUTATION_CAPABLE" == "true" ]]; then
    BRANCH=$(git -C "$CWD" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
    LOCK_FILE="$WORKTREE_ROOT/.dev-lock.$BRANCH"

    if [[ "$WORKTREE_ROOT" == *"/.claude/worktrees/"* \
        || -n "${CECELIA_ROUTING_VALIDATE_URL:-}" \
        || -n "${CECELIA_ROUTING_VALIDATION_TOKEN:-}" ]]; then
    scoped_url="${CECELIA_ROUTING_VALIDATE_URL:-}"
    scoped_token="${CECELIA_ROUTING_VALIDATION_TOKEN:-}"
    if [[ -n "$scoped_url" || -n "$scoped_token" ]]; then
        if [[ ! "$scoped_url" =~ ^https?://[^/[:space:]]+/api/brain/work-routing/validate$ ]] \
            || [[ ! "$scoped_token" =~ ^[a-f0-9]{64}$ ]]; then
            echo '{"decision":"block","reason":"route_violation: scoped routing authority malformed"}'
            exit 2
        fi
        routing_receipt_id="${CECELIA_ROUTING_RECEIPT_ID:-}"
        task_id="${CECELIA_TASK_ID:-}"
        run_id="${CECELIA_RUN_ID:-}"
        repo="${CECELIA_REPO:-}"
        lock_branch="${CECELIA_BRANCH:-}"
        base_sha="${CECELIA_BASE_SHA:-}"
    else
        if [[ ! -f "$LOCK_FILE" ]]; then
            echo '{"decision":"block","reason":"route_violation: live /dev routing receipt lock required"}'
            exit 2
        fi
        routing_receipt_id=$(jq -r '.routing_receipt_id // empty' "$LOCK_FILE" 2>/dev/null || true)
        task_id=$(jq -r '.task_id // empty' "$LOCK_FILE" 2>/dev/null || true)
        run_id=$(jq -r '.run_id // empty' "$LOCK_FILE" 2>/dev/null || true)
        repo=$(jq -r '.repo // empty' "$LOCK_FILE" 2>/dev/null || true)
        lock_branch=$(jq -r '.branch // empty' "$LOCK_FILE" 2>/dev/null || true)
        base_sha=$(jq -r '.base_sha // empty' "$LOCK_FILE" 2>/dev/null || true)
    fi
    if [[ -z "$routing_receipt_id" || -z "$task_id" || -z "$run_id" || -z "$repo" \
        || -z "$base_sha" || "$lock_branch" != "$BRANCH" ]]; then
        echo '{"decision":"block","reason":"route_violation: incomplete routing receipt lock"}'
        exit 2
    fi
    if [[ ! "$base_sha" =~ ^[a-f0-9]{40}$ ]] \
        || ! git -C "$WORKTREE_ROOT" cat-file -e "$base_sha^{commit}" 2>/dev/null \
        || ! git -C "$WORKTREE_ROOT" merge-base --is-ancestor "$base_sha" HEAD 2>/dev/null; then
        echo '{"decision":"block","reason":"route_violation: routing baseline is not current lineage"}'
        exit 2
    fi
    validation_url="${scoped_url:-${BRAIN_URL:-http://localhost:5221}/api/brain/work-routing/validate}"
    auth_args=()
    if [[ -n "$scoped_token" ]]; then
        auth_args=(-H "X-Harness-Route-Token: $scoped_token")
    elif [[ -n "${BRAIN_AUTH_TOKEN:-}" ]]; then
        auth_args=(-H "Authorization: Bearer $BRAIN_AUTH_TOKEN")
    fi
    validation=$(curl -fsS --max-time 5 -X POST "$validation_url" \
        -H 'Content-Type: application/json' ${auth_args[@]+"${auth_args[@]}"} \
        -d "$(jq -nc --arg routing_receipt_id "$routing_receipt_id" --arg task_id "$task_id" --arg run_id "$run_id" --arg repo "$repo" --arg branch "$BRANCH" --arg base_sha "$base_sha" '{routing_receipt_id:$routing_receipt_id,task_id:$task_id,run_id:$run_id,repo:$repo,branch:$branch,base_sha:$base_sha}')" 2>/dev/null || true)
    if [[ "$(printf '%s' "$validation" | jq -r '.valid // false' 2>/dev/null)" != "true" ]]; then
        echo '{"decision":"block","reason":"route_violation: receipt validation failed"}'
        exit 2
    fi
    fi
fi

exit 0
