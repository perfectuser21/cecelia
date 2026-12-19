#!/usr/bin/env bash
# 只读本地构建自检。不调用独立用例、登记器或签发器。
set -euo pipefail
if [[ $# != 5 || ! $1 =~ ^sha256:[0-9a-f]{64}$ || ! $3 =~ ^sha256:[0-9a-f]{64}$ || $4 == "$5" ]]; then
  echo '需要新镜像 ID、发布提交、原依赖镜像 ID、基线提交、候选提交' >&2
  exit 2
fi
for revision in "$2" "$4" "$5"; do
  [[ $revision =~ ^[a-f0-9]{40}$ && $(git --no-replace-objects rev-parse "$revision^{commit}") == "$revision" ]]
done
image=$1
release=$2
parent=$3
manifest=$(docker image inspect --format '{{index .Config.Labels "org.cecelia.qa.vitest"}}' "$image")
[[ $manifest =~ ^[0-9a-f]{64}$ ]]
options=(--rm -i --pull=never --network=none --read-only --cap-drop=ALL
  --security-opt=no-new-privileges --user=65534:65534 --memory=512m --memory-swap=512m
  --pids-limit=128 --cpus=1 "--tmpfs=/tmp:rw,noexec,nosuid,size=16m"
  "--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700"
  --workdir=/workspace --env=HOME=/tmp --env=LANG=C.UTF-8 --entrypoint=/bin/sh)
git --no-replace-objects archive "$release" | docker run "${options[@]}" "$image" -ceu '
  tar -xf - -C /workspace
  node --input-type=module -e "import {runOpsNotionPush} from \"./packages/brain/src/notion-push-sync.js\"; if(typeof runOpsNotionPush !== \"function\")process.exit(1)"
'
check=$(cat <<'NODE'
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
const [side,rev,release,parent,hash,kind,dir]=process.argv.slice(1);
const sha=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
const path="/opt/qa-vitest/manifest.json";
assert.equal(sha(path),hash);
const m=JSON.parse(readFileSync(path));
assert.equal(m.release,release);
assert.equal(m.image,parent);
assert.equal(m[side].revision,rev);
assert.equal(process.version,"v22.23.5");
assert.equal(sha(process.execPath),m.node_sha256);
assert.equal(m.node.replace(/^v/,""),process.versions.node);
assert.equal(m.npm,"10.8.2");
const tree=m[side][kind];
const file=kind==="root"?"../../package-lock.json":"package-lock.json";
assert.equal(tree.lock_sha256,sha(file));
const load=createRequire(import.meta.url);
for(const [pkg,key] of [["vitest","vitest"],["@vitest/coverage-v8","coverage"],["vite","vite"]]){
  const at=load.resolve(pkg+"/package.json");
  assert.ok(at.startsWith(dir+"/"));
  assert.equal(load(at).version,tree[key]);
}
assert.equal(tree.vitest,side==="base"?"1.6.1":"5.1.2");
assert.equal(tree.coverage,tree.vitest);
assert.equal(typeof (await import("vitest/node")).startVitest,"function");
await import("@vitest/coverage-v8");
console.log(side,kind,tree.vitest,tree.coverage,tree.vite,tree.lock_sha256);
NODE
)
for side in base head; do
  revision=$4
  if [[ $side == head ]]; then revision=$5; fi
  git --no-replace-objects archive "$revision" | docker run "${options[@]}" "$image" -ceu '
    tar -xf - -C /workspace
    for kind in root solo; do
      dir="/opt/qa-vitest/$1/$kind"
      for file in package.json package-lock.json packages/brain/package.json packages/brain/package-lock.json; do
        cmp "$file" "$dir/$file"
      done
      (
        cd "$dir/packages/brain"
        /opt/qa22/node --no-global-search-paths --input-type=module -e "$6" "$1" "$2" "$3" "$4" "$5" "$kind" "$dir"
      )
    done
  ' qa "$side" "$revision" "$release" "$parent" "$manifest" "$check"
done
