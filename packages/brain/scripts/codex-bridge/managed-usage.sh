#!/usr/bin/env bash

if [[ "$RETRY_COUNT" == 1 ]]; then
    USAGE_FILE="$(dirname "$CODEX_MANAGED_ARGS_FILE")/usage.json"
    USAGE_BATCHES=""
    save_usage() {
        if [[ -n "$USAGE_BATCHES" ]]; then
            (umask 077; jq -cs . <<< "$USAGE_BATCHES" > "$USAGE_FILE") || true
        fi
    }
    trap save_usage EXIT
fi

run_codex_turn() {
    local previous_usage ERR_FILE EVENTS usage
    previous_usage="$USAGE_BATCHES"
    USAGE_BATCHES="null"
    if ERR_FILE=$(mktemp "$(dirname "$CODEX_MANAGED_ARGS_FILE")/.stderr.XXXXXXXX"); then
        EVENTS=$(cd "$PROJECT_ROOT" && {
            CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec --model "$CODEX_MODEL" --json \
                "${CODEX_TURN_ARGS[@]}" "$CODEX_PROMPT" 2>"$ERR_FILE" |
                jq -Rc '. as $line | try fromjson catch {type:"invalid",line:$line} |
                    if .type=="turn.completed" then {usage:(.usage | {input_tokens,output_tokens,cached_input_tokens})}
                    elif .type=="item.completed" and .item.type=="agent_message" then {message:.item.text}
                    elif .type=="error" then {message:.message}
                    elif .type=="turn.failed" then {message:.error.message}
                    elif .type=="invalid" then
                        {message:(.line | [match("Quota exceeded|model (is not supported|not found)|failed to authenticate";"i").string][0] // "[redacted]")}
                    else empty end'
            exit "${PIPESTATUS[0]}"
        }) || CODEX_EXIT_CODE=$?
        usage=$(jq -cs '[.[] | select(has("usage")) | .usage]' <<< "$EVENTS") || usage=null
        USAGE_BATCHES="$previous_usage"$'\n'"$usage"
        CODEX_OUTPUT=$(jq -r '.message // empty' <<< "$EVENTS") || CODEX_OUTPUT=""
        CODEX_OUTPUT+=$'\n'"$(cat "$ERR_FILE")"
        rm -f "$ERR_FILE"
    else
        CODEX_OUTPUT=$(cd "$PROJECT_ROOT" && CODEX_HOME="$CODEX_HOME" "$CODEX_BIN" exec \
            --model "$CODEX_MODEL" \
            "${CODEX_TURN_ARGS[@]}" \
            "$CODEX_PROMPT" 2>&1) || CODEX_EXIT_CODE=$?
    fi
}

run_codex_turn
