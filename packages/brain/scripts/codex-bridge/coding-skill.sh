#!/usr/bin/env bash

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

uses_native_shipping() {
    [[ -n "$BRANCH" && -z "${POTETO_WORKSPACE_MANAGED:-}${POTETO_WORKSPACE_SHIPPING_RUN_ROOT:-}"
        && -z "${POTETO_TOONFLOW_MANAGED_BASE:-}${POTETO_TOONFLOW_SHIPPING_RUN_ROOT:-}" ]] || return 1
    [[ "$(git -C "$PROJECT_ROOT" branch --show-current)" == "$BRANCH" ]] || return 1
    case "$(git -C "$PROJECT_ROOT" remote get-url origin)" in
        https://github.com/perfectuser21/cecelia|https://github.com/perfectuser21/cecelia.git|git@github.com:perfectuser21/cecelia.git|ssh://git@github.com/perfectuser21/cecelia.git) ;;
        *) return 1 ;;
    esac
    jq -es --slurpfile release "$REPO_ROOT/.skills-source.json" '
        length == 1 and . == $release and (.[0] |
          .version == 1 and .repository == "perfectuser21/zenithjoy-skills" and .profile == "cecelia"
          and .loader_sha256 == "cdaa1161d4f90f6453ff910e87009f389141afd21b62dc92ed101819bda4541c"
          and (.revision | IN("3904b6d123e075bd0b38067b1a41a2eb98d8d0dd",
                              "91f5920e79a11b5b6da2054dd47cb89866032487",
                              "ce0ea7e19ac91122a30ac802e5311bcbf8424006")))
    ' "$PROJECT_ROOT/.skills-source.json" >/dev/null 2>&1 || return 1
    jq -es --arg id "$TASK_ID" --arg branch "$BRANCH" --arg run "${POTETO_EXPECTED_RUN:-}" \
        --arg owner "${POTETO_EXPECTED_OWNER:-}" '
        length == 1 and (.[0] | .id == $id and .payload.branch == $branch
          and (.payload.repo | IN("cecelia", "perfectuser21/cecelia"))
          and (.payload.base_repo == null or .payload.base_repo == "perfectuser21/cecelia")
          and (.status | IN("in_progress", "dispatched"))
          and (.claimed_by | strings | test("[^[:space:]]"))
          and ($run == "" or (.payload.current_run_id == $run and .claimed_by == $owner)))
    ' <<< "$TASK_SNAPSHOT" >/dev/null 2>&1
}

require_runner_binding() {
    BOUND_CLAIM=$(node -e '
        const [id, branch, run, owner, previous] = process.argv.slice(1);
        const prior = JSON.parse(previous);
        let task;
        try { task = JSON.parse(require("node:fs").readFileSync(0,"utf8")); } catch { process.exit(1); }
        if (!task || typeof task !== "object" || Array.isArray(task) || (task.id != null && task.id !== id)
            || (task.id == null && !task.title && !task.description)
            || ["blocked","paused","cancelled","canceled","failed"].includes(task.status)
            || (task.lease_until != null && !(Date.parse(task.lease_until) > Date.now()))) process.exit(1);
        if ((run || owner) && (task.id !== id || (task.payload?.current_run_id ?? "") !== run
            || (task.claimed_by ?? "") !== owner || (task.payload?.branch ?? branch) !== branch
            || !["in_progress","dispatched","queued"].includes(task.status))) process.exit(1);
        const claim = {
            claimed_at: task.claimed_at, claim_epoch: task.claim_epoch,
            branch: task.payload?.branch, leased: task.lease_until != null,
        };
        if (Object.keys(prior).some(key => prior[key] != null && prior[key] !== claim[key])) process.exit(1);
        process.stdout.write(JSON.stringify(claim));
    ' "$TASK_ID" "$BRANCH" "$BOUND_RUN" "$BOUND_OWNER" "$BOUND_CLAIM" <<< "$TASK_SNAPSHOT") || {
        echo "coding_managed_binding_lost" >&2
        exit 1
    }
}

recover_pr_context() {
    local attempt prior code
    for attempt in 1 2 3; do
        if DEVLOOP_ACTION=$(managed_pr_context); then return 0; else code=$?; fi
        if [[ "$code" != 75 || -z "$BOUND_RUN" || "$attempt" == 3 ]]; then break; fi
        prior=$(jq -cS '.result.ship_candidate' <<< "$TASK_SNAPSHOT")
        sleep "$attempt"
        TASK_SNAPSHOT=$(read_task || true)
        finish_verified_task
        require_runner_binding
        [[ "$(jq -cS '.result.ship_candidate' <<< "$TASK_SNAPSHOT")" == "$prior" ]] || break
    done
    echo 'coding_pr_resume_unconfirmed: 原任务候选与 GitHub PR 身份无法确认' >&2
    exit 1
}
