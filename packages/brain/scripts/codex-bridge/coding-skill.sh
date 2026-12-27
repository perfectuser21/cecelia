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
        if PR_CONTEXT=$(managed_pr_context); then return 0; else code=$?; fi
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

read_managed_shipping_request() {
    local output="$1" declaration
    [[ -f "$output" && ! -L "$output" ]] || return 1
    declaration=$(head -c 1025 "$output") || return 1
    [[ "${#declaration}" -le 1024 ]] || return 1
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      const { readShippingEvidence } = await import(pathToFileURL(process.argv[1]));
      if (!readShippingEvidence(JSON.parse(readFileSync(0, "utf8")))) process.exitCode = 1;
    ' "$SCRIPT_DIR/../../src/lib/coding-pathway-completion.js" <<< "$TASK_SNAPSHOT" || return 1
    jq -ces --arg id "$TASK_ID" --arg branch "$BRANCH" \
        --arg run "${SHIPPING_RUN_ROOT##*/}" --arg base "$SHIPPING_BASE" \
        --arg repo "$SHIPPING_REPO" --arg base_ref "$SHIPPING_BASE_REF" --argjson task "$TASK_SNAPSHOT" '
        select(length == 1) | .[0] | . as $request |
        $task.result.ship_candidate as $candidate |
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
          and $candidate.pr_state == "OPEN" and $candidate.merged == false)
        | $request' <<< "$declaration" 2>/dev/null
}

record_managed_shipping() {
    local turn="$1" output="$2" declaration state step
    declaration=$(read_managed_shipping_request "$output") || return 0
    state=$(managed_pr_context OPEN state) && [[ "$state" == OPEN ]] || return 0
    (umask 077; printf '%s\n' "$declaration" > "$turn/approved.json") || return 1
    mv -f "$turn/approved.json" "$SHIPPING_RUN_ROOT/shipping-request.json" || return 1

    for ((step=0; step<120; step++)); do
        sleep 5
        TASK_SNAPSHOT=$(read_task || true)
        [[ -n "$TASK_SNAPSHOT" ]] || break
        if ! read_managed_shipping_request "$output" >/dev/null; then break; fi
        (require_runner_binding) || break
        if state=$(managed_pr_context "" state) && [[ "$state" == MERGED || "$state" == CLOSED ]]; then
            rm -f "$SHIPPING_RUN_ROOT/shipping-request.json"
            TASK_SNAPSHOT=$(read_task || true)
            return
        fi
    done
    rm -f "$SHIPPING_RUN_ROOT/shipping-request.json"
}
