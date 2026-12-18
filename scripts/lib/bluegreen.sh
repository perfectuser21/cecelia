#!/usr/bin/env bash
# scripts/lib/bluegreen.sh
# 蓝绿切换：green canary 验证健康后才切；失败保留 blue 原封不动。
# 可被 brain-deploy.sh source，也可被单测 source 调用（docker 命令走 PATH，可 mock）。
#
# 根因：brain-deploy.sh 原先"先删后建"——docker rm -f blue → compose up 建新，
# 坏镜像/中断时旧容器已删致 5221 outage（2026-07-05 实证，issue f38f989f）。
# 不变量：任何 docker rm -f <blue> 只能在 green canary health 通过之后发生。
#
# 2026-07-10 追加：自杀竞态修法（sidecar）+ blue 存活守卫（bluegreen_guard_blue）
set -uo pipefail

# _url_encode：纯 bash 百分号编码（容器内无 jq/python3，见 url-encode.sh 注释）
# shellcheck disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/url-encode.sh"

# send_bark <msg>：紧急部署告警走 Bark（不走飞书）。未配 token 静默跳过。
# 整个函数 non-fatal：通知失败不阻塞部署（避免容器内无 jq 等依赖缺失致 exit 127）。
send_bark() {
  # shellcheck disable=SC1091
  (
    set +e
    local msg="$1"
    [[ -f "$HOME/.credentials/bark.env" ]] && source "$HOME/.credentials/bark.env"
    if [[ -z "${BARK_TOKEN:-}" ]]; then
      echo "  [bark] 未配 BARK_TOKEN，跳过推送"
      return 0
    fi
    local title body
    title=$(_url_encode "Brain部署")
    body=$(_url_encode "$msg")
    if curl -sf --max-time 10 "https://api.day.app/${BARK_TOKEN}/${title}/${body}?group=brain-deploy" >/dev/null 2>&1; then
      echo "  [bark] 已推送: $msg"
    else
      echo "  [bark] 推送失败(不阻塞): $msg"
    fi
  ) || true
}

# bluegreen_guard_blue <name>: 验证 blue 容器仍在运行，否则尝试 docker start + Bark 告警。
# 在任何部署失败路径中调用，确保 5221 生产流量不中断。
bluegreen_guard_blue() {
  local blue="${1:-cecelia-node-brain}"
  local state
  state=$(docker inspect --format '{{.State.Status}}' "$blue" 2>/dev/null || echo "missing")
  case "$state" in
    running)
      echo "[bluegreen-guard] ✅ blue($blue) 仍在运行"
      return 0
      ;;
    exited|created|paused|restarting)
      echo "[bluegreen-guard] ⚠️ blue($blue) 状态=${state}，尝试 docker start..."
      if docker start "$blue" >/dev/null 2>&1; then
        echo "[bluegreen-guard] ✅ docker start $blue 成功，蓝绿已恢复"
        send_bark "⚠️ 蓝绿守卫：blue($blue) 在失败路径后停止(state=${state})，已 docker start 恢复。请检查部署日志。"
      else
        echo "[bluegreen-guard] ❌ docker start $blue 失败"
        send_bark "🚨 蓝绿守卫：blue($blue) 停止且无法恢复！5221 可能宕机，请立即人工介入。"
      fi
      ;;
    missing)
      echo "[bluegreen-guard] ❌ blue($blue) 容器不存在！蓝绿承诺已被打破。"
      send_bark "🚨 蓝绿承诺被打破：blue($blue) 容器不存在！5221 可能宕机，请立即人工介入。"
      ;;
    *)
      echo "[bluegreen-guard] ⚠️ blue($blue) 未知状态=${state}"
      ;;
  esac
}

# bluegreen_canary_host：宿主执行探活走 localhost；deploy webhook 在 Brain 容器内
# 执行时，必须走 host.docker.internal 才能访问宿主发布的 TEMP_PORT。
bluegreen_canary_host() {
  if [[ -n "${CANARY_HOST:-}" ]]; then
    printf '%s\n' "$CANARY_HOST"
  elif [[ -f /.dockerenv ]]; then
    printf '%s\n' 'host.docker.internal'
  else
    printf '%s\n' 'localhost'
  fi
}

# bluegreen_wait_for_stable_http <green> <port> <timeout> <canary_url> <required>
# 同一可访问 URL 必须连续成功 required 次才放行。复用 5223 时，刚移除的旧
# canary/proxy 可能短暂回一个 200；单点成功会让 smoke 打到尚未 ready 的新容器。
# 成功时把稳定 URL 写入 BLUEGREEN_HEALTHY_URL。
bluegreen_wait_for_stable_http() {
  local green="$1"
  local port="$2"
  local timeout="$3"
  local canary_url="$4"
  local required="${5:-3}"
  local elapsed=0 consecutive=0 last_url="" green_ip="" probe_url="" hs=""

  BLUEGREEN_HEALTHY_URL=""
  while [[ "$elapsed" -lt "$timeout" ]]; do
    probe_url=""
    if curl -sf --max-time 3 "${canary_url}/api/brain/tick/status" >/dev/null 2>&1; then
      probe_url="$canary_url"
    else
      green_ip=$(docker inspect "$green" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' 2>/dev/null) || true
      if [[ -n "$green_ip" ]] \
          && curl -sf --max-time 3 "http://${green_ip}:${port}/api/brain/tick/status" >/dev/null 2>&1; then
        probe_url="http://${green_ip}:${port}"
      fi
    fi

    if [[ -n "$probe_url" ]]; then
      if [[ "$probe_url" == "$last_url" ]]; then
        consecutive=$((consecutive + 1))
      else
        last_url="$probe_url"
        consecutive=1
      fi
      if [[ "$consecutive" -ge "$required" ]]; then
        BLUEGREEN_HEALTHY_URL="$probe_url"
        return 0
      fi
    else
      consecutive=0
      last_url=""
    fi

    hs=$(docker inspect "$green" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' 2>/dev/null || echo missing)
    [[ "$hs" == "unhealthy" ]] && return 1
    sleep 2
    elapsed=$((elapsed + 2))
  done
  return 1
}

# bluegreen_green_run_args <blue> <env_file>：把 blue 的 env 写成 env-file、卷拼成 -v，
# 并在当前 shell 设置 GREEN_RUN_ARGS。blue 的 env 值可能含空格（QIUMI_MODEL_MAP 等），
# 拼成 `-e K=V` 字符串再不加引号展开会把 docker run 参数打散（2026-09-23 Gate3 全红根因），
# 所以值只经 env-file 传递。Docker env-file 不能承载多行 PEM：该值从
# inspect JSON 单独解析到当前 shell，env-file 只写变量名，避免值进入 argv/日志。
# 调用者不得用命令替换，否则 export 会困在子 shell 中。
bluegreen_green_run_args() {
  local blue="$1" env_file="$2" vols=""
  local inspect_file="${2}.inspect.json" key_file="${2}.poteto-public-key"

  unset POTETO_INDEPENDENT_E2E_PUBLIC_KEY
  rm -f "$key_file"
  : > "$inspect_file" && : > "$env_file" || return 1
  chmod 600 "$inspect_file" "$env_file" || { rm -f "$inspect_file"; return 1; }
  if ! docker inspect "$blue" --format '{{json .Config.Env}}' > "$inspect_file"; then
    rm -f "$inspect_file"
    return 1
  fi
  if ! node - "$inspect_file" "$env_file" "$key_file" <<'NODE'
const fs = require('node:fs');
const [input, envFile, keyFile] = process.argv.slice(2);
const env = JSON.parse(fs.readFileSync(input, 'utf8'));
if (!Array.isArray(env)) throw new Error('blue Config.Env is not an array');

const keyName = 'POTETO_INDEPENDENT_E2E_PUBLIC_KEY';
let publicKey;
const output = [];
for (const entry of env) {
  if (typeof entry !== 'string') throw new Error('blue Config.Env contains a non-string value');
  const separator = entry.indexOf('=');
  const name = separator === -1 ? entry : entry.slice(0, separator);
  const value = separator === -1 ? '' : entry.slice(separator + 1);
  if (name === keyName) {
    if (publicKey !== undefined || value.length === 0) throw new Error('invalid Poteto public key env');
    publicKey = value;
    output.push(keyName);
  } else {
    if (entry.includes('\n') || entry.includes('\r')) throw new Error(`multiline env is unsupported: ${name}`);
    output.push(entry);
  }
}
fs.writeFileSync(envFile, `${output.join('\n')}\n`, { mode: 0o600 });
if (publicKey !== undefined) fs.writeFileSync(keyFile, publicKey, { mode: 0o600 });
NODE
  then
    rm -f "$inspect_file" "$key_file"
    return 1
  fi
  rm -f "$inspect_file"
  if [[ -f "$key_file" ]]; then
    IFS= read -r -d '' POTETO_INDEPENDENT_E2E_PUBLIC_KEY < "$key_file" || \
      [[ -n "${POTETO_INDEPENDENT_E2E_PUBLIC_KEY:-}" ]] || { rm -f "$key_file"; return 1; }
    export POTETO_INDEPENDENT_E2E_PUBLIC_KEY
    rm -f "$key_file"
  fi
  vols=$(docker inspect "$blue" --format '{{range .Mounts}}-v {{.Source}}:{{.Destination}}{{if not .RW}}:ro{{end}} {{end}}' 2>/dev/null || echo "")
  GREEN_RUN_ARGS="--env-file ${env_file} ${vols} -e CECELIA_INTERNAL_TOKEN"
  export GREEN_RUN_ARGS
}

# bluegreen_swap：green canary 验证后原子切。入参走 env：
#   BLUE_NAME(默认 cecelia-node-brain) / GREEN_NAME(默认 cecelia-node-brain-green)
#   TEMP_PORT(默认 5233，故意避开 dashboard-slot-server.cjs 的默认端口 5223——两者曾撞车导致
#   green canary pre-swap smoke 恒败，见 scripts/__tests__/bluegreen-temp-port-collision.test.sh)
#   / TARGET_VERSION(必填，镜像 tag) / HEALTH_TIMEOUT(默认 60)
#   GREEN_RUN_ARGS(可选，起 green 的额外 docker run 参数：env/mounts 等)
#   DEPLOY_ROOT_DIR(核心 smoke 根目录；设置后启动 compose sidecar 规避自杀竞态)
# 返回：0 = green 健康、blue 已删（或 sidecar 已启动将删）、compose up 将由 sidecar 完成
#       1 = green 未通过 或 sidecar 启动失败、blue 原封不动（调用方应 exit 1 终止部署）
bluegreen_swap() {
  local blue="${BLUE_NAME:-cecelia-node-brain}"
  local green="${GREEN_NAME:-cecelia-node-brain-green}"
  local port="${TEMP_PORT:-5233}"
  local timeout="${HEALTH_TIMEOUT:-60}"
  local version="${TARGET_VERSION:?TARGET_VERSION 必填}"
  local stable_required="${GREEN_STABLE_SUCCESSES:-3}"
  local canary_host canary_url
  canary_host=$(bluegreen_canary_host)
  canary_url="http://${canary_host}:${port}"

  echo "[bluegreen] 起 green canary（${green}，端口 ${port}，tick 关）..."
  docker rm -f "$green" >/dev/null 2>&1 || true
  # green 必须加入 blue 所在网络：webhook 链路里本脚本在 blue 容器内执行，
  # 容器内 localhost:${port} 是 blue 自己的 loopback 而非宿主端口；green 落默认
  # bridge 则与 blue 跨网络隔离 → health/smoke 全部秒拒（2026-07-15 Gate3 全红根因）。
  local blue_net="" net_args="" port_args="-p ${port}:5221" green_port_env=""
  blue_net=$(docker inspect "$blue" --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null | awk '{print $1}') || true
  if [[ "$blue_net" == "host" ]]; then
    # host 网络（us-vps compose）：-p 被 docker 丢弃，容器内直接绑宿主端口 →
    # green 必须用 BRAIN_PORT 换绑定口，否则与 blue 抢 5221 起不来
    # （2026-09-17 实锤：green "port 5221 still in use" 循环重试，health 恒败）。
    # green_port_env 必须排在 GREEN_RUN_ARGS 之后，覆盖从 blue 复制来的 BRAIN_PORT=5221。
    net_args="--network host"
    port_args=""
    green_port_env="-e BRAIN_PORT=${port}"
    # host 网络下执行环境（blue 容器）的 loopback 就是宿主 loopback，green:${port} 直达；
    # host.docker.internal 在 Linux docker 默认不存在，探活会恒败（2026-09-17 03:26 实锤）。
    # 注意与 bridge 情形相反（那里容器内 localhost 是自己，见 canary-host 回归测试）——
    # 仅此 host 分支覆写，CANARY_HOST 显式指定时仍以其为准。
    canary_host="${CANARY_HOST:-localhost}"
    canary_url="http://${canary_host}:${port}"
  elif [[ -n "$blue_net" ]]; then
    net_args="--network ${blue_net}"
  fi
  # BRAIN_DEPLOY_CANARY=1 关 tick，避免 canary 与 blue 连同一 DB double-dispatch。
  # GREEN_RUN_ARGS 只能含无空格 token（--env-file/-v/-e NAME），blue 的 env 值走 env-file
  # （见 bluegreen_green_run_args）；docker 的 stderr 必须留在日志里，否则失败原因不可见。
  local run_err=""
  # shellcheck disable=SC2086
  if ! run_err=$(docker run -d --name "$green" ${port_args} ${net_args} \
        -e BRAIN_DEPLOY_CANARY=1 ${GREEN_RUN_ARGS:-} ${green_port_env} "${CECELIA_RELEASE_IMAGE:-cecelia-brain:${version}}" 2>&1 >/dev/null); then
    echo "[bluegreen] green 起容器失败，保留 blue：${run_err}"
    docker rm -f "$green" >/dev/null 2>&1 || true
    send_bark "green 镜像 v${version} 启动失败，已保留旧版(5221不受影响)"
    bluegreen_guard_blue "$blue"
    return 1
  fi

  # 只接受可被后续 smoke 复用的 HTTP URL，且必须连续稳定成功。
  # Docker health 仅用于 unhealthy 时提前失败，不能代替 HTTP 放行。
  local green_url=""
  if ! bluegreen_wait_for_stable_http \
      "$green" "5221" "$timeout" "$canary_url" "$stable_required"; then
    echo "[bluegreen] ❌ green 健康检查未通过，保留 blue($blue) 原封不动"
    docker rm -f "$green" >/dev/null 2>&1 || true
    send_bark "green 镜像 v${version} 健康检查失败，已保留旧版(5221不受影响)"
    bluegreen_guard_blue "$blue"
    return 1
  fi
  green_url="$BLUEGREEN_HEALTHY_URL"

  # ── Pre-swap 核心 smoke（T2 闸）─────────────────────────────────────────────
  # green 健康后、切换前跑 smoke-core.txt，任一失败 → 保留 blue 不切。
  # SKIP_PRE_SWAP_SMOKE=1 可紧急绕过（须 Bark 告警记录）。
  local core_list="${DEPLOY_ROOT_DIR:-}/packages/brain/config/smoke/smoke-core.txt"
  local smoke_dir="${DEPLOY_ROOT_DIR:-}/packages/brain/scripts/smoke"
  if [[ "${SKIP_PRE_SWAP_SMOKE:-0}" == "1" ]]; then
    echo "[bluegreen] ⚠️  SKIP_PRE_SWAP_SMOKE=1，跳过 pre-swap smoke（紧急模式）"
    send_bark "⚠️ brain-deploy 紧急模式：SKIP_PRE_SWAP_SMOKE=1，pre-swap smoke 已跳过，v${version}"
  else
    if [[ -z "${DEPLOY_ROOT_DIR:-}" || ! -r "$core_list" ]]; then
      echo "[bluegreen] ❌ 核心 smoke 清单不可读取或 DEPLOY_ROOT_DIR 未设置，保留 blue($blue) 不切"
      docker rm -f "$green" >/dev/null 2>&1 || true
      bluegreen_guard_blue "$blue"
      return 1
    fi
    echo "[bluegreen] 跑 pre-swap 核心 smoke（${green_url}，预算 ${SMOKE_CORE_TIMEOUT_SECS:-600}s）..."
    local _smoke_failed=0 _smoke_ran=0 _smoke_start _smoke_elapsed
    _smoke_start=$(date +%s)
    while IFS= read -r _script || [[ -n "$_script" ]]; do
      [[ "$_script" =~ ^[[:space:]]*# ]] && continue
      [[ -z "${_script// }" ]] && continue
      local _sf="${smoke_dir}/${_script}"
      if [[ ! -f "$_sf" ]]; then
        echo "  [pre-swap-smoke] ❌ ${_script} 不存在"
        _smoke_failed=$((_smoke_failed + 1))
        continue
      fi
      _smoke_ran=$((_smoke_ran + 1))
      _smoke_elapsed=$(( $(date +%s) - _smoke_start ))
      if [[ "$_smoke_elapsed" -ge "${SMOKE_CORE_TIMEOUT_SECS:-600}" ]]; then
        echo "  [pre-swap-smoke] ⏰ 超时 ${SMOKE_CORE_TIMEOUT_SECS:-600}s，中止 smoke"
        _smoke_failed=$((_smoke_failed + 1))
        break
      fi
      if BRAIN_URL="${green_url}" bash "$_sf"; then
        echo "  [pre-swap-smoke] ✅ ${_script}"
      else
        echo "  [pre-swap-smoke] ❌ ${_script}"
        _smoke_failed=$((_smoke_failed + 1))
      fi
    done < "$core_list"
    if [[ "$_smoke_ran" -eq 0 ]]; then
      echo "  [pre-swap-smoke] ❌ 核心 smoke 清单没有可执行条目"
      _smoke_failed=$((_smoke_failed + 1))
    fi
    _smoke_elapsed=$(( $(date +%s) - _smoke_start ))
    echo "  [pre-swap-smoke] 共跑 ${_smoke_ran} 条，失败 ${_smoke_failed} 条，用时 ${_smoke_elapsed}s"
    if [[ "$_smoke_failed" -gt 0 ]]; then
      echo "[bluegreen] ❌ pre-swap smoke 未通过（${_smoke_failed} 条失败），保留 blue($blue) 不切"
      docker rm -f "$green" >/dev/null 2>&1 || true
      send_bark "pre-swap smoke 失败 v${version}（${_smoke_failed}/${_smoke_ran} 条），已保留 blue(5221不受影响)"
      bluegreen_guard_blue "$blue"
      return 1
    fi
    echo "[bluegreen] ✅ pre-swap smoke 全部通过（${_smoke_ran} 条，${_smoke_elapsed}s），继续切换"
  fi
  # ─────────────────────────────────────────────────────────────────────────

  echo "[bluegreen] ✅ green 健康，切换：清 canary → 启 compose sidecar → 删 blue"
  docker rm -f "$green" >/dev/null 2>&1 || true   # canary 仅验证用，切换前清掉

  # ── 自杀竞态防护（2026-07-10 生产宕机根因）────────────────────────────────
  # 问题：brain-deploy.sh 在 cecelia-node-brain 容器内运行，直接调
  # "docker rm -f blue" 会即刻 SIGKILL 本进程，后续 compose up 永远无法执行 →
  # 5221 空窗宕机（本次 incident 根因）。
  # 解法：在删 blue 之前，先在宿主侧启动独立 sidecar 容器（不受 brain 容器
  # 生命周期影响）。sidecar 等 blue 消失后执行 docker compose up -d，新 Brain
  # 接管 5221。若 sidecar 启动失败则终止切换，blue 保留（fail-safe）。
  # ─────────────────────────────────────────────────────────────────────────
  local root_dir="${DEPLOY_ROOT_DIR:-}"
  local env_region="${ENV_REGION:-us}"
  local sidecar_name="cecelia-bluegreen-sidecar"

  if [[ -n "$root_dir" ]]; then
    if [[ -z "${CECELIA_INTERNAL_ENV_FILE:-}" || ! -f "$CECELIA_INTERNAL_ENV_FILE" ]]; then
      echo "[bluegreen] ❌ sidecar 无法读取内部鉴权凭据 SSOT，终止切换（blue 保留）"
      send_bark "⚠️ 蓝绿 sidecar 缺少内部鉴权凭据 SSOT v${version}，已保留 blue（5221 仍可用）"
      return 1
    fi
    local expected_sha="${EXPECTED_SHA:-}"
    [[ -n "$expected_sha" ]] || expected_sha=$(git -C "$root_dir" rev-parse HEAD 2>/dev/null) || return 1
    if [[ ! "$expected_sha" =~ ^[a-f0-9]{40}$ ]]; then
      echo "[bluegreen] ❌ 缺少部署目标 SHA，终止切换（blue 保留）"
      return 1
    fi
    # docker run -d 只确认sidecar创建；目标SHA错误必须在blue仍存活时拦截。
    if ! timeout -k 2 8 docker image inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "GIT_SHA"}}{{.}}{{end}}{{end}}' "${CECELIA_RELEASE_IMAGE:-cecelia-brain:${version}}" \
      | node -e 'let s="";process.stdin.on("data",x=>{s+=x;if(s.length>128)process.exit(1)});process.stdin.on("end",()=>{if(s.trim()!=="GIT_SHA="+process.argv[1])process.exit(1)})' "$expected_sha"; then
      echo "[bluegreen] ❌ 目标镜像 SHA 未确认，终止切换（blue 保留）"
      return 1
    fi
    docker rm -f "$sidecar_name" >/dev/null 2>&1 || true  # 清理上次残留

    # 实际blue的不可变ID是本次恢复目标；保护别名不承担目标绑定。
    local blue_img
    blue_img=$(docker inspect "$blue" --format '{{.Image}}') || { echo '[bluegreen] 实际blue镜像查询失败，保留blue' >&2; return 1; }
    [[ "$blue_img" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo '[bluegreen] 实际blue镜像ID非法，保留blue' >&2; return 1; }
    # 现有retention/janitor仍识别此保留别名；写入失败不授权猜测tag恢复。
    if docker tag "$blue_img" cecelia-brain:blue-fallback 2>/dev/null; then
      echo "[bluegreen] 前驱保护别名已更新: ${blue_img:0:20}..."
    else
      echo '[bluegreen] 前驱保护别名未写入；恢复仍只绑定本次不可变ID' >&2
    fi

    # ── 读取 BARK_TOKEN（供 sidecar 告警用）──────────────────────────────────
    local bark_token=""
    # shellcheck disable=SC1091
    [[ -f "$HOME/.credentials/bark.env" ]] && \
      bark_token=$(bash -c 'source "$1"; echo "${BARK_TOKEN:-}"' _ "$HOME/.credentials/bark.env" 2>/dev/null) || true

    echo "[bluegreen] 启动 compose sidecar（${sidecar_name}）以规避自杀竞态..."
    # 使用 cecelia-brain 镜像（已含 docker-cli + docker-cli-compose），
    # 挂载 docker.sock 和部署根目录，等 blue 消失后执行 compose up。
    # sidecar 脚本（bluegreen-sidecar.sh）通过 root_dir 挂载可访问，
    # 失败时按显式交接的实际blue镜像ID恢复（见 bluegreen-sidecar.sh）。
    # sidecar 的健康/收尾经既有 Docker socket 在固定容器内执行；网络配置保持现状。
    local retention_mounts=()
    if [[ -n "${CECELIA_IMAGE_DEPLOYMENT_ID:-}" ]]; then
      retention_mounts=(-v "${CECELIA_IMAGE_RETENTION_DIR}:${CECELIA_IMAGE_RETENTION_DIR}:rw"
        -v /mnt/openclaw_data/docker:/run/cecelia-docker-data:ro
        -e "CECELIA_IMAGE_DEPLOYMENT_ID=${CECELIA_IMAGE_DEPLOYMENT_ID}"
        -e "CECELIA_IMAGE_RETENTION_DIR=${CECELIA_IMAGE_RETENTION_DIR}")
    fi
    if docker run -d --rm \
        ${retention_mounts[@]+"${retention_mounts[@]}"} \
        --name "$sidecar_name" \
        --add-host=host.docker.internal:host-gateway \
        -v /var/run/docker.sock:/var/run/docker.sock \
        -v "${root_dir}:${root_dir}:rw" \
        -v "${CECELIA_INTERNAL_ENV_FILE}:${CECELIA_INTERNAL_ENV_FILE}:ro" \
        -w "${root_dir}" \
        -e "BRAIN_VERSION=${version}" \
        -e "CECELIA_RELEASE_IMAGE=${CECELIA_RELEASE_IMAGE:-}" \
        -e "EXPECTED_SHA=${expected_sha}" \
        -e "CECELIA_PREVIOUS_IMAGE=${blue_img}" \
        -e "ENV_REGION=${env_region}" \
        -e "DEPLOY_ROOT=${root_dir}" \
        -e "CECELIA_INTERNAL_ENV_FILE=${CECELIA_INTERNAL_ENV_FILE}" \
        -e "BARK_TOKEN=${bark_token}" \
        "${CECELIA_RELEASE_IMAGE:-cecelia-brain:${version}}" \
        bash "${root_dir}/scripts/lib/bluegreen-sidecar.sh" >/dev/null 2>&1; then
      BLUEGREEN_HANDOFF=1
      echo "[bluegreen] ✅ sidecar 已启动，将在 blue 删除后完成 compose up（失败自动回退 blue-fallback）"
    else
      echo "[bluegreen] ❌ sidecar 启动失败，终止切换（blue 保留，5221 不受影响）"
      send_bark "⚠️ 蓝绿 sidecar 启动失败 v${version}，已保留 blue（5221 仍用旧版），请检查 docker 状态"
      return 1  # fail-safe：不删 blue
    fi
  else
    echo "[bluegreen] ℹ️ DEPLOY_ROOT_DIR 未设置，跳过 sidecar（launchd 模式下正常，compose up 由调用方负责）"
  fi

  docker rm -f "$blue" >/dev/null 2>&1 || true    # ← 仅在 green 通过且 sidecar 已启动后才删 blue
  # Docker 模式下本行及以下不会执行（docker rm -f 自杀），launchd 模式下正常执行。
  return 0
}
