#!/usr/bin/env bash
set -euo pipefail

hook="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/pre-commit"
sandbox=$(mktemp -d)
trap 'rm -r "$sandbox"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
export HOME="$sandbox" GIT_CONFIG_GLOBAL="$sandbox/gitconfig" GIT_CONFIG_NOSYSTEM=1
cd "$sandbox"
git init -q -b main
git remote add origin https://github.com/perfectuser21/zenithjoy-skills.git

check_branch() {
    local branch=$1 expected=$2 actual=0
    git symbolic-ref HEAD "refs/heads/$branch"
    bash "$hook" || actual=$?
    echo "$branch exit=$actual"
    [[ "$actual" == "$expected" ]]
}

git config init.defaultBranch staging
check_branch staging 1
git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/release/stable
check_branch staging 0
check_branch feature/my-feature 0
check_branch cp-0610134109-test-feature 0
touch .dev-mode.cp-0610134109-test-feature
check_branch cp-0610134109-test-feature 0
check_branch main 1
check_branch master 1
check_branch release/stable 1
git remote set-url origin https://github.com/perfectuser21/cecelia.git
VITEST=1 JEST_WORKER_ID=1 check_branch main 1
