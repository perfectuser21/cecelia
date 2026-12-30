#!/usr/bin/env bash
# 候选可借用可信 SSH Docker context；不修改默认 daemon 或全局 Docker 环境。
# US生产Brain容器只有SSH挂载，没有宿主context元数据；首次旧webhook拉取新main时也适用。
# 显式context优先；显式空HOST仍允许测试/独立宿主选择本地daemon。
if [[ "${ENV_REGION:-}" == us && -f /.dockerenv && -z "${BRAIN_CANDIDATE_DOCKER_CONTEXT:-}" && -z "${BRAIN_CANDIDATE_DOCKER_HOST+x}" ]]; then
    export BRAIN_CANDIDATE_DOCKER_HOST=ssh://administrator@100.71.151.105
fi
release_stage() {
    [[ "$1" =~ ^[a-f0-9]{40}$ ]] || return 0
    local image="${4:--}"
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || image=-
    local deployment="${CECELIA_IMAGE_DEPLOYMENT_ID:--}"
    [[ "$deployment" =~ ^[a-f0-9-]{36}$ ]] || deployment=-
    printf 'RELEASE_STAGE %s %s %s %s %s\n' "$1" "$2" "$3" "$image" "$deployment" >&2 || true
}

# 回收边界每条CLI有界；失联不能让EXIT清理长期阻塞或伪装查询成功。
candidate_docker_cli() {
    if [[ "${CANDIDATE_GC_BOUNDED:-false}" != true ]]; then docker "$@"; return; fi
    node - "$@" <<'NODE'
const {spawnSync}=require('child_process');
const r=spawnSync('docker',process.argv.slice(2),{encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024});
if(r.stdout)process.stdout.write(r.stdout);if(r.stderr)process.stderr.write(r.stderr);
if(r.error)console.error('候选回收CLI未确认：'+r.error.message);
process.exit(r.status??1);
NODE
}
candidate_docker_target() {
    local context="${BRAIN_CANDIDATE_DOCKER_CONTEXT:-}" endpoint="${BRAIN_CANDIDATE_DOCKER_HOST:-}"
    if [[ -z "$context" ]]; then
        if [[ -n "$endpoint" ]]; then
            [[ "$endpoint" =~ ^ssh://[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(:[0-9]+)?$ ]] || { echo '候选 Docker 端点必须使用固定 SSH 主机' >&2; return 1; }
            candidate_target=(--host "$endpoint")
        else
            candidate_target=()
        fi
        return
    fi
    [[ "$context" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo '非法候选 Docker context' >&2; return 1; }
    endpoint=$(candidate_docker_cli context inspect "$context" --format '{{.Endpoints.docker.Host}}') || return 1
    [[ "$endpoint" == ssh://?* ]] || { echo '候选 Docker context 必须使用 SSH' >&2; return 1; }
    candidate_target=(--context "$context")
}
candidate_docker() {
    local -a candidate_target
    candidate_docker_target || return 1
    candidate_docker_cli ${candidate_target[@]+"${candidate_target[@]}"} "$@"
}

# containerd 的 inspect.Size 只计内容。按当前 ID 的完整展开量核算，不抵扣共享层。
candidate_image_usage() (
    set -o pipefail
    local inspected
    [[ "$1" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    inspected=$(candidate_docker image inspect --format '{{.Size}}' "$1") || return 1
    [[ "$inspected" =~ ^[1-9][0-9]*$ ]] || return 1
    local -a candidate_target
    candidate_docker_target || return 1
    python3 -c '
import http.client, json, signal, subprocess, sys

def measure():
    image_id, inspected, *target = sys.argv[1:]
    # SSH dial-stdio 在 stdin EOF 时可能取消尚未读完的请求。
    with subprocess.Popen(["docker", *target, "system", "dial-stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as docker:
        class ResponseStream:
            def makefile(self, mode):
                return docker.stdout
        def timeout(*_):
            raise TimeoutError("候选 Docker API 超时")
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(60)
        try:
            docker.stdin.write(b"GET /v1.48/images/json?manifests=true HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            docker.stdin.flush()
            response = http.client.HTTPResponse(ResponseStream())
            response.begin()
            body = response.read()
            docker.stdin.close()
            if docker.wait() != 0:
                raise ValueError("候选 Docker API 断链")
        finally:
            signal.alarm(0)
            if docker.poll() is None:
                docker.kill()
    if response.status != 200:
        raise ValueError(f"Docker API HTTP {response.status}")
    image, = (item for item in json.loads(body) if item["Id"] == image_id)
    manifest, = (item for item in image["Manifests"] if item["Kind"] == "image")
    data = manifest["ImageData"]
    platform = data["Platform"]
    if manifest["Available"] is not True or (platform["os"], platform["architecture"]) != ("linux", "amd64"):
        raise ValueError("缺少可用的 linux/amd64 镜像")
    unpacked = data["Size"]["Unpacked"]
    content, total = manifest["Size"]["Content"], manifest["Size"]["Total"]
    disk = image["Size"]
    if type(unpacked) is not int or unpacked < 0 or any(type(n) is not int or n <= 0 for n in (content, total, disk)):
        raise ValueError("镜像占用无效")
    if content + unpacked != total or disk < total:
        raise ValueError("镜像占用不一致")
    print(max(disk - unpacked, int(inspected)), unpacked)

try:
    measure()
except (KeyError, TypeError, ValueError, OSError, http.client.HTTPException) as error:
    sys.exit(f"候选镜像导入占用未知：{error}")
' "$1" "$inspected" ${candidate_target[@]+"${candidate_target[@]}"}
)

candidate_import_bytes() (
    set -o pipefail
    local usage content unpacked layers helper
    usage=$(candidate_image_usage "$1") || return 1
    read -r content unpacked <<< "$usage"
    if [[ "$unpacked" == 0 ]]; then
        # buildx --load 跨架构时可能只存压缩层。只读校验导出流，生产端尚未 load。
        layers=$(candidate_docker image inspect --format '{{json .RootFS.Layers}}' "$1") || return 1
        helper="$(dirname "${BASH_SOURCE[0]}")/brain-image-archive.py"
        unpacked=$(candidate_docker image save "$1" | python3 "$helper" "$layers") || {
            release_stage "${BUILD_SHA:-}" us_import archive "$1"
            return 1
        }
    fi
    [[ "$content" =~ ^[1-9][0-9]*$ && "$unpacked" =~ ^[1-9][0-9]*$ ]] || return 1
    python3 -c '
import sys
image, content, unpacked = sys.argv[1:]
budget = int(content) + int(unpacked)
print(f"[release] image={image} content_bytes={content} unpacked_bytes={unpacked} import_bytes={budget}", file=sys.stderr)
print(budget)
' "$1" "$content" "$unpacked"
)

# 美国生产库与 Docker 共用数据盘。只读挂载缺失时不能接受容器根盘的余量。
brain_us_disk_budget() {
    local compose="${COMPOSE_FILE:-}" image_bytes=0 status
    [[ "${compose##*/}" != docker-compose.yml ]] || return 0
    if [[ -n "${1:-}" ]]; then
        image_bytes=$(candidate_import_bytes "$1") || return 1
    fi
    brain_us_disk_sample "$image_bytes" && return 0 || status=$?
    [[ "$status" == 75 && "${ENV_REGION:-}" == us && "$compose" == docker-compose.us-vps.yml &&
       "${ROOT_DIR:-}" == /root/cecelia && "${CECELIA_IMAGE_RETENTION_DIR:-}" == /mnt/openclaw_data/cecelia-janitor &&
       -n "${CECELIA_IMAGE_DEPLOYMENT_ID:-}" && -z "${BRAIN_CANDIDATE_DOCKER_CONTEXT:-}" &&
       "${BRAIN_CANDIDATE_DOCKER_HOST:-}" == ssh://administrator@100.71.151.105 ]] || return 1
    /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root /usr/local/bin/node \
        /root/cecelia/scripts/brain-image-retention/release-archive.mjs \
        "$CECELIA_IMAGE_DEPLOYMENT_ID" "${VERSION:-}" "${EXPECTED_SHA:-}" "${1:-}" 9>&9 || return 1
    brain_us_disk_sample "$image_bytes" || return 1
}

brain_us_disk_sample() {
    local image_bytes="$1" binding device sample mount=/run/cecelia-docker-data
    binding=$(docker inspect cecelia-node-brain --format \
        '{{range .Mounts}}{{if eq .Destination "'"$mount"'"}}{{println .Type .Source .RW}}{{end}}{{end}}') || return 1
    [[ "$binding" == 'bind /mnt/openclaw_data/docker false' ]] || return 1
    device=$(docker exec cecelia-node-brain awk -v target="$mount" '
        $5 == target {
            if (++count != 1 || $6 !~ /(^|,)ro(,|$)/ || $(NF-3) != "-") exit 1
            print $(NF-1)
        }
    ' /proc/self/mountinfo) || return 1
    # BusyBox 按路径查询会返回同设备的首个挂载（如 /etc/hosts）。
    sample=$(docker exec cecelia-node-brain df -Pk) || return 1
    node - "$mount" "$sample" "$image_bytes" "$device" <<'NODE'
const [mount, sample, bytes, device] = process.argv.slice(2);
const [header, ...rows] = sample.split('\n');
if (header.trim().replace(/\s+/g, ' ') !== 'Filesystem 1024-blocks Used Available Capacity Mounted on') process.exit(1);
const matches = rows.map(row => row.trim().split(/\s+/)).filter(fields => fields.includes(mount));
if (matches.length !== 1) process.exit(1);
const [fields] = matches;
if (fields.length !== 6 || fields[5] !== mount || fields[0] !== device || !/^(100|[1-9]?\d)%$/.test(fields[4])) process.exit(1);
const sizes = fields.slice(1, 4);
if (!sizes.every(value => /^(0|[1-9][0-9]*)$/.test(value))) process.exit(1);
const [total, used, free] = sizes.map(BigInt);
if (used + free > total) process.exit(1);
const available = free * 1024n;
const required = 5n * 1024n ** 3n + BigInt(bytes);
const shortfall = available > required ? 0n : required + 1n - available;
console.log(`[release] us_available_bytes=${available} required_bytes=${required} shortfall_bytes=${shortfall}`);
if (available > BigInt(Number.MAX_SAFE_INTEGER) || required > BigInt(Number.MAX_SAFE_INTEGER)) process.exit(1);
if (available <= required) process.exit(75);
NODE
}

# 同一不可变镜像在构建端与生产端都必须通过身份/平台校验。
candidate_verify_image() {
    local executor="$1" image="$2" sha="$3" actual
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ && "$sha" =~ ^[a-f0-9]{40}$ ]] || return 1
    actual=$("$executor" image inspect --format '{{.Id}}' "$image") || return 1
    [[ "$actual" == "$image" ]] || { echo '候选镜像 ID 不符' >&2; return 1; }
    actual=$("$executor" image inspect --format '{{.Os}}/{{.Architecture}}' "$image") || return 1
    [[ "$actual" == linux/amd64 ]] || { echo '候选镜像必须为 linux/amd64' >&2; return 1; }
    actual=$("$executor" image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image") || return 1
    actual=$(printf '%s\n' "$actual" | sed -n 's/^GIT_SHA=//p')
    [[ "$actual" == "$sha" ]] || { echo '候选镜像 SHA 不符' >&2; return 1; }
}

# 构建前落本人票据：不从历史候选tag/验收回执追认所有权。
candidate_image_prepare() {
    local file="$1" tag="$2" sha="$3" candidate production inventory
    local CANDIDATE_GC_BOUNDED=true
    candidate=$(candidate_docker info --format '{{.ID}}') || return 1
    production=$(candidate_docker_cli info --format '{{.ID}}') || return 1
    inventory=$(candidate_docker image ls --all --quiet --no-trunc) || return 1
    CANDIDATE_INVENTORY="$inventory" node - "$file" "$tag" "$sha" "$candidate" "$production" <<'NODE'
const fs=require('fs'),[file,tag,sha,candidate,production]=process.argv.slice(2);
const ids=process.env.CANDIDATE_INVENTORY.split(/\s+/).filter(Boolean);
if(!candidate.trim()||!production.trim()||ids.some(id=>!/^sha256:[a-f0-9]{64}$/.test(id)))process.exit(1);
fs.writeFileSync(file,JSON.stringify({schema:1,tag,sha,candidate,production,preexisting:ids}),{flag:'wx',mode:0o600});
NODE
}

# 可证明为本次独占的跨机副本才回收；任何未知均保留，绝不force/prune。
candidate_image_cleanup() {
    local file="${BRAIN_CANDIDATE_OWNERSHIP_FILE:-}" expected_sha="${1:-}" expected_image="${2:-}"
    local CANDIDATE_GC_BOUNDED=true
    local fields tag sha candidate production metadata target containers container referenced actual_candidate actual_production
    [[ -n "$file" && -f "$file" ]] || return 0
    fields=$(node - "$file" "$expected_sha" <<'NODE'
const fs=require('fs');try{const d=JSON.parse(fs.readFileSync(process.argv[2]));
if(d.delete_attempted){console.error('候选副本保留：此前删除结果未确认，不重发');process.exit(1);}
if(d.schema!==1||!/^cecelia-brain:candidate-[a-f0-9]{40}-[a-f0-9-]{36}$/.test(d.tag)||!/^([a-f0-9]{40})$/.test(d.sha)||!Array.isArray(d.preexisting)||d.preexisting.some(x=>!/^sha256:[a-f0-9]{64}$/.test(x))||!d.candidate||!d.production||(process.argv[3]&&d.sha!==process.argv[3]))process.exit(1);
console.log([d.tag,d.sha,d.candidate,d.production].join('\n'));}catch{process.exit(1)}
NODE
    ) || return 1
    tag=$(printf '%s\n' "$fields" | sed -n '1p'); sha=$(printf '%s\n' "$fields" | sed -n '2p')
    candidate=$(printf '%s\n' "$fields" | sed -n '3p'); production=$(printf '%s\n' "$fields" | sed -n '4p')
    [[ "$candidate" != "$production" ]] || { echo "候选副本保留：构建与生产为同一daemon" >&2; return 0; }
    actual_candidate=$(candidate_docker info --format '{{.ID}}') || return 1
    actual_production=$(candidate_docker_cli info --format '{{.ID}}') || return 1
    [[ "$actual_candidate" == "$candidate" && "$actual_production" == "$production" ]] || { echo '候选副本保留：daemon身份已变化' >&2; return 1; }
    metadata=$(candidate_docker image inspect --format '{{json .}}' "$tag") || return 1
    target=$(CANDIDATE_METADATA="$metadata" node - "$file" "$expected_image" <<'NODE'
const fs=require('fs');try{const d=JSON.parse(fs.readFileSync(process.argv[2])),m=JSON.parse(process.env.CANDIDATE_METADATA);
if(!/^sha256:[a-f0-9]{64}$/.test(m.Id)||d.preexisting.includes(m.Id)||(d.image&&d.image!==m.Id)||(process.argv[3]&&m.Id!==process.argv[3])||!Array.isArray(m.RepoTags)||m.RepoTags.length!==1||m.RepoTags[0]!==d.tag||!Array.isArray(m.RepoDigests)||!(m.RepoDigests.length===0||(m.RepoDigests.length===1&&m.RepoDigests[0]==='cecelia-brain@'+m.Id))||!m.Config?.Env?.includes('GIT_SHA='+d.sha))process.exit(1);
console.log(m.Id);}catch{process.exit(1)}
NODE
    ) || { echo '候选副本保留：镜像非本次独占或元数据未知' >&2; return 0; }
    containers=$(candidate_docker ps -aq --no-trunc) || return 1
    if [[ -n "$containers" ]]; then
        local -a ids=() batch
        local offset index rows row
        # 拒绝残缺或重复的清单；只把完整的容器 ID 交给 inspect。
        awk 'seen[$0]++ {exit 1}' <<< "$containers" || return 1
        while IFS= read -r container; do
            [[ "$container" =~ ^[a-f0-9]{64}$ ]] || return 1
            ids+=("$container")
        done <<< "$containers"
        # 每批共用一次跨机调用，仍受回收超时约束。逐行核对身份和顺序。
        for ((offset=0; offset<${#ids[@]}; offset+=16)); do
            batch=("${ids[@]:offset:16}")
            rows=$(candidate_docker inspect --type=container --format '{{.Id}} {{.Image}}' "${batch[@]}") || return 1
            index=0
            while IFS= read -r row; do
                ((index < ${#batch[@]})) || return 1
                referenced=${row#* }
                [[ "$row" == "${batch[index]} $referenced" && "$referenced" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
                [[ "$referenced" != "$target" ]] || { echo "候选副本保留：仍有容器引用" >&2; return 0; }
                index=$((index+1))
            done <<< "$rows"
            ((index == ${#batch[@]})) || return 1
        done
    fi
    actual_candidate=$(candidate_docker info --format '{{.ID}}') || return 1
    actual_production=$(candidate_docker_cli info --format '{{.ID}}') || return 1
    [[ "$actual_candidate" == "$candidate" && "$actual_production" == "$production" ]] || { echo '候选副本保留：daemon身份已变化' >&2; return 1; }
    node - "$file" "$target" <<'NODE'
const fs=require('fs'),p=process.argv[2],d=JSON.parse(fs.readFileSync(p));
if(d.delete_attempted)process.exit(1);
d.delete_attempted=true;d.cleanup_status='delete_unknown';d.delete_target=process.argv[3];
fs.writeFileSync(p+'.cleanup',JSON.stringify(d),{flag:'wx',mode:0o600});fs.renameSync(p+'.cleanup',p);
NODE
    [[ $? == 0 ]] || return 1
    candidate_docker image rm "$target" || { echo '候选副本删除结果未确认：保留票据，不重发' >&2; return 1; }
    rm -f "$file"
}
