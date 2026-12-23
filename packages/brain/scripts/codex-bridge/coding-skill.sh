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
    jq -es 'length == 2 and .[0] == .[1] and (.[0] |
        .repository == "perfectuser21/zenithjoy-skills" and .profile == "cecelia"
        and .revision == "3904b6d123e075bd0b38067b1a41a2eb98d8d0dd")' \
        "$REPO_ROOT/.skills-source.json" "$PROJECT_ROOT/.skills-source.json" >/dev/null 2>&1 || return 1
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
