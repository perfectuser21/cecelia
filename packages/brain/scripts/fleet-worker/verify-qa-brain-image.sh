#!/usr/bin/env bash
# 仅供开发者在本地作同镜像、同程序对照，不登记或签发独立验收结果。
set -euo pipefail
if [[ $# != 3 || ! $1 =~ ^sha256:[0-9a-f]{64}$ || ! $2 =~ ^[0-9a-f]{40}$ || ! $3 =~ ^[0-9a-f]{40}$ || $2 == "$3" ]]; then
  echo '需要镜像 ID、基线提交、候选提交，均使用完整摘要且提交不能相同' >&2
  exit 2
fi
image=$1
repo=$(git rev-parse --show-toplevel)
check="$(cd -- "$(dirname -- "$0")" && pwd -P)/qa-brain-projection-check.mjs"
[[ -f "$check" ]]
for revision in "$2" "$3"; do
  [[ $(git --no-replace-objects -C "$repo" rev-parse "$revision^{commit}") == "$revision" ]]
done

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
for revision in "$2" "$3"; do
  git --no-replace-objects -C "$repo" archive "$revision" | docker run --rm -i --pull=never \
    --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=65534:65534 \
    --memory=512m --pids-limit=128 --cpus=1 --tmpfs=/tmp:rw,noexec,nosuid,size=16m \
    --tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700 \
    --workdir=/workspace --env=HOME=/tmp -v "$check:/check.mjs:ro" --entrypoint=/bin/sh "$image" \
    -ceu 'tar -xf - -C /workspace; node /check.mjs' >"$work/$revision"
done

python3 - "$work" "$2" "$3" <<'PY'
import json
import pathlib
import sys

def unique_object(pairs):
    if len(pairs) != len(dict(pairs)):
        sys.exit('检查结果包含重复字段')
    return dict(pairs)

prefix = 'QA_PROJECTION='
for revision, expected in zip(sys.argv[2:], (False, True)):
    lines = (pathlib.Path(sys.argv[1]) / revision).read_text(encoding='utf-8').splitlines()
    rows = [line for line in lines if line.startswith(prefix)]
    if len(rows) != 1 or lines[-1] != rows[0]:
        sys.exit(f'{revision} 缺少唯一的末行检查结果')
    data = json.loads(rows[0][len(prefix):], object_pairs_hook=unique_object)
    if not isinstance(data, list) or len(data) != 2:
        sys.exit(f'{revision} 运行结果数量不符')
    for row, status in zip(data, ('success', 'failed')):
        if not (isinstance(row, dict) and set(row) == {'status','linked','body'}
                and row['status'] == status and row['linked'] is expected and row['body'] is expected):
            sys.exit(f'{revision} {status} 运行关联或正文不符合预期')
    print(revision, rows[0])
PY
