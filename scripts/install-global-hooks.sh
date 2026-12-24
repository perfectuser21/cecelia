#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source_hook=$(realpath "$script_dir/dev/hooks/pre-commit")
hooks_dir="$HOME/.git-hooks"
target="$hooks_dir/pre-commit"

if configured=$(git config --global --includes --path --get core.hooksPath); then
    if [[ "${configured%/}" != "$hooks_dir" ]]; then
        echo "已有自定义 core.hooksPath，保留原配置：$configured" >&2
        exit 1
    fi
elif [[ $? != 1 ]]; then
    exit 1
fi

if [[ ! -x "$source_hook" ]]; then
    echo "提交钩子不可执行：$source_hook" >&2
    exit 1
fi

mkdir -p "$hooks_dir"
if [[ -L "$target" || -e "$target" ]]; then
    if [[ ! -L "$target" || ! "$target" -ef "$source_hook" ]]; then
        echo "保留已有自定义钩子：$target" >&2
        exit 1
    fi
else
    ln -s "$source_hook" "$target"
fi

if [[ -z "$configured" ]]; then
    git config --global core.hooksPath "$hooks_dir"
fi
echo "全局提交钩子已安装：$target → $source_hook"
