#!/usr/bin/env bash
# Cecelia 分支保护 Hook
set -euo pipefail

# ===== 共享工具函数 =====
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/hook-utils.sh
if ! source "$SCRIPT_DIR/../lib/hook-utils.sh" 2>/dev/null; then
    echo "[ERROR] hook-utils.sh 加载失败: $SCRIPT_DIR/../lib/hook-utils.sh" >&2
    exit 2
fi

# ===== jq 检查 =====
if ! command -v jq &>/dev/null; then
    echo "[ERROR] jq 未安装，分支保护无法工作" >&2
    exit 2
fi

# ===== JSON 输入处理 =====
INPUT=$(cat)
if ! echo "$INPUT" | jq empty >/dev/null 2>&1; then
    echo "[ERROR] 无效的 JSON 输入" >&2
    exit 2
fi

TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name // .operation // ""' 2>/dev/null || echo "")
if [[ "$TOOL_NAME" != "Write" && "$TOOL_NAME" != "Edit" ]]; then
    exit 0
fi

FILE_PATH=$(echo "$INPUT" | jq -r '.tool_input.file_path // .file_path // ""' 2>/dev/null || echo "")
if [[ -z "$FILE_PATH" ]]; then
    exit 0
fi

if echo "$FILE_PATH" | grep -qE '(^|/)\.dev-mode(\.[^/]+)?$'; then
    exit 0
fi

# ===== 全局配置目录保护 =====
HOME_DIR="${HOME:-/home/$(whoami)}"
REAL_FILE_PATH="$FILE_PATH"
if [[ "$FILE_PATH" == *".."* ]]; then
    echo "[ERROR] 路径包含 '..' 不允许" >&2
    exit 2
fi
if command -v realpath &>/dev/null; then
    REAL_FILE_PATH=$(realpath -s "$FILE_PATH" 2>/dev/null) || \
    REAL_FILE_PATH=$(realpath "$FILE_PATH" 2>/dev/null) || \
    REAL_FILE_PATH="$FILE_PATH"
fi

# hooks 目录：全部保护
if [[ "$REAL_FILE_PATH" == "$HOME_DIR/.claude/hooks/"* ]] || \
   [[ "$FILE_PATH" == "$HOME_DIR/.claude/hooks/"* ]]; then
    echo "[ERROR] 禁止直接修改全局 hooks 目录" >&2
    exit 2
fi

# 全局 skills 目录：直接放行（skills 已迁至 zenithjoy-skills repo，不再需要保护）
# 全局 skills 放行
if [[ "$REAL_FILE_PATH" == "$HOME_DIR/.claude/skills/"* ]] || \
   [[ "$FILE_PATH" == "$HOME_DIR/.claude/skills/"* ]]; then
    exit 0
fi

# ===== 判断是否需要保护 =====
NEEDS_PROTECTION=false
if [[ "$FILE_PATH" == *"/skills/"* ]] || \
   [[ "$FILE_PATH" == *"/hooks/"* ]] || \
   [[ "$FILE_PATH" == *"/.github/"* ]]; then
    NEEDS_PROTECTION=true
fi
EXT="${FILE_PATH##*.}"
case "$EXT" in
    ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|hpp|rb|php|swift|kt|sh)
        NEEDS_PROTECTION=true ;;
esac
if [[ "$NEEDS_PROTECTION" == "false" ]]; then
    exit 0
fi

# ===== 获取 git 仓库信息 =====
FILE_DIR=$(dirname "$FILE_PATH")
[[ ! -d "$FILE_DIR" ]] && FILE_DIR=$(dirname "$FILE_DIR")
if ! cd "$FILE_DIR" 2>/dev/null; then
    echo "[ERROR] 无法进入目录: $FILE_DIR" >&2
    exit 2
fi

PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || echo "")
if [[ -z "$PROJECT_ROOT" ]]; then
    echo "[ERROR] 不在 git 仓库中" >&2
    exit 2
fi

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [[ -z "${CURRENT_BRANCH}" ]]; then
    echo "[ERROR] 无法获取当前分支名" >&2
    exit 2
fi

# ===== 分支检查：cp-* 为唯一合法格式 =====
if [[ "${CURRENT_BRANCH}" =~ ^cp-[0-9]{8,10}-[a-z0-9][a-z0-9_-]*$ ]]; then

    # Worktree 检测（双重保险）
    GIT_DIR_PATH=$(git rev-parse --git-dir 2>/dev/null || echo "")
    IS_WORKTREE=false
    if [[ "$GIT_DIR_PATH" == *"worktrees"* ]]; then
        IS_WORKTREE=true
    elif [[ -n "$GIT_DIR_PATH" && -f "${GIT_DIR_PATH}/gitdir" ]]; then
        IS_WORKTREE=true
    fi
    if [[ "$IS_WORKTREE" == false ]]; then
        echo "  必须在独立 worktree 中开发（当前在主仓库 ${CURRENT_BRANCH}）" >&2
        echo "[SKILL_REQUIRED: dev]" >&2
        exit 2
    fi

    # 僵尸 Worktree 检测
    COMMITS_AHEAD=0
    if AHEAD_OUTPUT=$(git log "origin/main..${CURRENT_BRANCH}" --oneline 2>/dev/null); then
        COMMITS_AHEAD=$(echo "$AHEAD_OUTPUT" | grep -c . 2>/dev/null || echo 0)
        COMMITS_AHEAD=$(clean_number "$COMMITS_AHEAD")
    fi
    if [[ "$COMMITS_AHEAD" -eq 0 ]]; then
        REMOTE_BRANCH=$(git ls-remote --heads origin "${CURRENT_BRANCH}" 2>/dev/null || echo "FETCH_FAILED")
        if [[ "$REMOTE_BRANCH" != "FETCH_FAILED" && -n "$REMOTE_BRANCH" ]]; then
            echo "  僵尸 Worktree：分支 ${CURRENT_BRANCH} 已合并到 main" >&2
            echo "[SKILL_REQUIRED: dev]" >&2
            exit 2
        fi
    fi

    LOCK="$PROJECT_ROOT/.dev-lock.$CURRENT_BRANCH"
    MARKER="$PROJECT_ROOT/.dev-mode.$CURRENT_BRANCH"
    # 在途 codex-bridge 会把标记复制为文本锁，交付阶段随后只更新标记。
    if [[ -f "$LOCK" && ! -L "$LOCK" && -f "$MARKER" && ! -L "$MARKER" ]] &&
        awk -v branch="$CURRENT_BRANCH" '
            FNR == 1 && $0 != "dev" { exit 1 }
            FNR == 2 && $0 != "branch: " branch { exit 1 }
            FNR == 3 && /^session_id: CODEX_.+/ {
                if (session && session != $0) exit 1
                session = $0
                matches++
            }
            END { if (matches != 2) exit 1 }
        ' "$LOCK" "$MARKER"; then
        exit 0
    fi
    if [[ -e "$LOCK" || -L "$LOCK" ]]; then
        if [[ ! -f "$LOCK" || -L "$LOCK" ]] || ! jq -e -s --arg branch "$CURRENT_BRANCH" --arg root "$PROJECT_ROOT" '
            length == 1 and (.[0] | .branch == $branch and .worktree_path == $root
                and (.owner_session | type == "string" and length > 0))
        ' "$LOCK" >/dev/null; then
            echo "  /dev 会话锁与当前工作树不符" >&2
            exit 2
        fi
    elif [[ ! -f "$MARKER" || -L "$MARKER" ]]; then
        echo "  缺少 /dev 会话锁，请运行 /dev" >&2
        exit 2
    fi
    # 所有检查通过，放行
    exit 0
fi

# 禁止的分支（非 cp-* 分支不允许写代码）
echo "  只能在 cp-MMDDHHNN-task-name 分支修改代码（当前: ${CURRENT_BRANCH}）" >&2
echo "  请先运行 /dev 创建 cp-* 分支" >&2
echo "[SKILL_REQUIRED: dev]" >&2
exit 2
