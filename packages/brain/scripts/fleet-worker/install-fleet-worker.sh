#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
TEMPLATE="$SCRIPT_DIR/com.cecelia.fleet-worker.plist.template"
LABEL='com.perfect21.fleet-worker'
ACCESS_LABEL='com.perfect21.fleet-worker-docker-access'
INSTALL_DIR="${FLEET_WORKER_INSTALL_DIR:-/Library/LaunchDaemons}"
LOG_DIR="${FLEET_WORKER_LOG_DIR:-/var/log/cecelia}"
LAUNCHCTL="${FLEET_WORKER_LAUNCHCTL:-/bin/launchctl}"
PLUTIL="${FLEET_WORKER_PLUTIL:-/usr/bin/plutil}"
ID_COMMAND="${FLEET_WORKER_ID:-/usr/bin/id}"
READLINK="${FLEET_WORKER_READLINK:-/usr/bin/readlink}"
ACL_LIST="${FLEET_WORKER_ACL_LIST:-/bin/ls}"
CHMOD="${FLEET_WORKER_CHMOD:-/bin/chmod}"
CHOWN="${FLEET_WORKER_CHOWN:-/usr/sbin/chown}"
STAT="${FLEET_WORKER_STAT:-/usr/bin/stat}"
MOVE="${FLEET_WORKER_MV:-/bin/mv}"
SLEEP="${FLEET_WORKER_SLEEP:-/bin/sleep}"
STARTUP_PROBE="${FLEET_WORKER_STARTUP_PROBE:-}"
STARTUP_ATTEMPTS="${FLEET_WORKER_STARTUP_ATTEMPTS:-20}"
PREFLIGHT_ATTEMPTS="${FLEET_WORKER_PREFLIGHT_ATTEMPTS:-10}"
PREFLIGHT_RETRY_SECONDS="${FLEET_WORKER_PREFLIGHT_RETRY_SECONDS:-1}"
DOCKER_SOCKET_LINK='/var/run/docker.sock'
DEFAULT_NODE_PROBE="$SCRIPT_DIR/node-probe.cjs"
NODE_PROBE="${FLEET_WORKER_NODE_PROBE:-$DEFAULT_NODE_PROBE}"
NODE_EXECUTABLE="${FLEET_WORKER_NODE_EXECUTABLE:-$(command -v node || true)}"
WORKER_SOURCE="$SCRIPT_DIR/fleet-worker.cjs"
PROBE_SOURCE="$SCRIPT_DIR/node-probe.cjs"
PROFILE_REGISTRY_SOURCE="$SCRIPT_DIR/../../config/fleet-node-profiles.json"
LOCAL_RESOURCE_ADMISSION_SOURCE="$SCRIPT_DIR/local-resource-admission.cjs"
SCRIPT_RUNNER_SOURCE="$SCRIPT_DIR/script-runner.cjs"
SCRIPT_DOCKER_SOURCE="$SCRIPT_DIR/script-docker.cjs"
RESOURCE_POLICY_SOURCE="$SCRIPT_DIR/attempt-resource-policy.cjs"
CONTAINER_IDENTITY_SOURCE="$SCRIPT_DIR/attempt-container-identity.cjs"
# 专用 runner 仅打包，不增加服务入口或默认可执行 profile。
AUXILIARY_FILES=(workflow-only-runtime.cjs gpu-observation.cjs drain-owner.cjs runtime-config.cjs baseline-probe.cjs app-server-profile.cjs app-server-docker.cjs app-server-attach.cjs app-server-stream.cjs app-server-runner.cjs app-server-rpc.cjs app-server-stream-hub.cjs app-server-contract.json app-server-shim.cjs linux-cgroup.cjs linux-resource-probe.cjs coding-http.cjs managed-investigation.cjs managed-investigation-release.cjs coding-runner.cjs coding-poteto.cjs managed-coding-repositories.cjs poteto-qa-probe.mjs poteto-qa-cases.mjs)
STAGED_AUXILIARY_FILES=('')
PRIOR_AUXILIARY_MODES=('' '' '' '' '' '' '' '' '' '' '' '' '' '' '' '')
WORKSPACE_MANAGER_SOURCE="$SCRIPT_DIR/workspace-manager.cjs"
ATTEMPT_RUNNER_SOURCE="$SCRIPT_DIR/attempt-runner.cjs"
ORCHESTRATOR_RUNNER_SOURCE="$SCRIPT_DIR/orchestrator-runner.cjs"
ATTEMPT_RESOURCES_SOURCE="$SCRIPT_DIR/attempt-resources.cjs"
CREDENTIAL_ENVELOPE_SOURCE="$SCRIPT_DIR/credential-envelope.cjs"
GITHUB_CREDENTIAL_ENVELOPE_SOURCE="$SCRIPT_DIR/github-credential-envelope.cjs"
ACCESS_HELPER_SOURCE="$SCRIPT_DIR/refresh-fleet-worker-docker-access.sh"
ACCESS_TEMPLATE="$SCRIPT_DIR/com.cecelia.fleet-worker-docker-access.plist.template"
DRAIN_MARKER="${FLEET_WORKER_DRAIN_MARKER:-/var/run/cecelia/fleet-worker.drain}"
RUNNER_DIGEST=''
CANONICAL_RUNNER_DIGEST=''
canonical_expected=''
POSTGRES_IMAGE=''
DISK_MIN_FREE_GIB=''
WORKER_BIND_HOST=''
WORKER_PORT='5231'
WORKER_DOCKER_HOST='unix:///var/run/docker.sock'
EXISTING_CONFIG_SNAPSHOT=''
EXISTING_CONFIG_HELPER="$SCRIPT_DIR/install-existing-config.py"
BRAIN_HEALTH_URL=''
LOCK_DIR=''
BACKUP_DIR=''
STAGED_WORKER=''
STAGED_PROBE=''
STAGED_PROFILE_REGISTRY=''
STAGED_LOCAL_RESOURCE_ADMISSION=''
STAGED_SCRIPT_RUNNER=''
STAGED_SCRIPT_DOCKER=''
STAGED_RESOURCE_POLICY=''
STAGED_CONTAINER_IDENTITY=''
STAGED_WORKSPACE_MANAGER=''
STAGED_ATTEMPT_RUNNER=''
STAGED_ORCHESTRATOR_RUNNER=''
STAGED_ATTEMPT_RESOURCES=''
STAGED_CREDENTIAL_ENVELOPE=''
STAGED_GITHUB_CREDENTIAL_ENVELOPE=''
STAGED_PLIST=''
STAGED_ACCESS_HELPER=''
STAGED_ACCESS_PLIST=''
STAGED_CODING_PROFILE=''
CODING_RELEASE_SHA=''
prior_coding_profile_mode=''
ACL_ADDED=false
ACL_HOME=''
ORBSTACK_DIR_ACL_ADDED=false
ACL_ORBSTACK_DIR=''
RUN_DIR_ACL_ADDED=false
ACL_RUN_DIR=''
SOCKET_ACL_ADDED=false
DOCKER_SOCKET_TARGET=''
INSTALL_SUCCEEDED=false

case "$INSTALL_DIR" in
  */Library/LaunchDaemons)
    SYSTEM_ROOT="${INSTALL_DIR%/Library/LaunchDaemons}"
    ;;
  *)
    SYSTEM_ROOT=''
    ;;
esac
RUNTIME_DIR="${FLEET_WORKER_RUNTIME_DIR:-$SYSTEM_ROOT/usr/local/libexec/cecelia/fleet-worker}"
DEFAULT_CODING_PROFILE="$SYSTEM_ROOT/usr/local/etc/cecelia/coding-launcher.json"
CODING_LAUNCHER_PROFILE="$DEFAULT_CODING_PROFILE"
CODING_LAUNCHER="$RUNTIME_DIR/coding-poteto.cjs"
TOOLCHAIN_BIN="$SYSTEM_ROOT/usr/local/libexec/cecelia/toolchain/bin"
COMMAND_PATH="$TOOLCHAIN_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
WORKER_COMMAND_PATH="$COMMAND_PATH"
WORKER_SCRIPT="$RUNTIME_DIR/fleet-worker.cjs"
PROFILE_REGISTRY_SCRIPT="$RUNTIME_DIR/fleet-node-profiles.json"
LOCAL_RESOURCE_ADMISSION_SCRIPT="$RUNTIME_DIR/local-resource-admission.cjs"
SCRIPT_RUNNER_SCRIPT="$RUNTIME_DIR/script-runner.cjs"
SCRIPT_DOCKER_SCRIPT="$RUNTIME_DIR/script-docker.cjs"
RESOURCE_POLICY_SCRIPT="$RUNTIME_DIR/attempt-resource-policy.cjs"
CONTAINER_IDENTITY_SCRIPT="$RUNTIME_DIR/attempt-container-identity.cjs"
WORKSPACE_MANAGER_SCRIPT="$RUNTIME_DIR/workspace-manager.cjs"
ATTEMPT_RUNNER_SCRIPT="$RUNTIME_DIR/attempt-runner.cjs"
ORCHESTRATOR_RUNNER_SCRIPT="$RUNTIME_DIR/orchestrator-runner.cjs"
ATTEMPT_RESOURCES_SCRIPT="$RUNTIME_DIR/attempt-resources.cjs"
CREDENTIAL_ENVELOPE_SCRIPT="$RUNTIME_DIR/credential-envelope.cjs"
GITHUB_CREDENTIAL_ENVELOPE_SCRIPT="$RUNTIME_DIR/github-credential-envelope.cjs"
ACCESS_HELPER="$RUNTIME_DIR/refresh-fleet-worker-docker-access.sh"
WORKTREE_ROOT="${FLEET_WORKER_REPO_ROOT:-$SYSTEM_ROOT/var/lib/cecelia/repository}"
FLEET_DATA_ROOT="${FLEET_WORKER_DATA_ROOT:-$SYSTEM_ROOT/var/lib/cecelia/fleet-worker}"
WORKER_TOKEN_FILE="${FLEET_WORKER_TOKEN_FILE:-$FLEET_DATA_ROOT/worker-token}"
# ORBSTACK_HOME 推导链：env 覆盖 → docker.sock 属主(拒 root/_cecelia) → SUDO_USER(拒 root/_cecelia) → /var/empty
# 2026-08-08：默认死值 /var/empty 使 _cecelia 探测不到 OrbStack，手动直跑 installer 必挂 orbstack 前置
DOCKER_SOCKET_PATH="${FLEET_WORKER_DOCKER_SOCKET:-/var/run/docker.sock}"
derive_orbstack_home() {
  local owner=''
  if [[ -e "$DOCKER_SOCKET_PATH" ]]; then
    owner="$("$STAT" -f '%Su' "$DOCKER_SOCKET_PATH" 2>/dev/null || true)"
  fi
  if [[ -z "$owner" || "$owner" == root || "$owner" == _cecelia ]]; then
    owner="${SUDO_USER:-}"
  fi
  if [[ -n "$owner" && "$owner" != root && "$owner" != _cecelia \
    && "$owner" =~ ^[A-Za-z0-9._-]+$ ]]; then
    printf '/Users/%s' "$owner"
  else
    printf '/var/empty'
  fi
}
ORBSTACK_HOME="${FLEET_WORKER_ORBSTACK_HOME:-$(derive_orbstack_home)}"
SHARED_TMPDIR="${FLEET_WORKER_SHARED_TMPDIR:-$SYSTEM_ROOT/Users/Shared/cecelia-fleet-tmp}"

usage() {
  echo "usage: $0 <us-mac-m4|xian-mac-m4|xian-mac-m1> [--render-to PATH|--apply]" >&2
}

die() {
  echo "$1" >&2
  exit "${2:-1}"
}

require_machine() {
  case "$1" in
    us-mac-m4|xian-mac-m4|xian-mac-m1) ;;
    *) die "unknown_fleet_node" 64 ;;
  esac
}

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  value="${value//\'/&apos;}"
  printf '%s' "$value"
}

load_runner_digest() {
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] || return 1
  (
    cd "$REPO_ROOT"
    FLEET_WORKER_PROFILE_MACHINE="$machine_id" \
      "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { getDeploymentNodeProfile as getNodeProfile } from './packages/brain/src/orchestrator/fleet-node/node-profile.js';

const profile = getNodeProfile(process.env.FLEET_WORKER_PROFILE_MACHINE);
process.stdout.write(profile.runner_image_digest);
NODE
  )
}

load_postgres_image() {
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] || return 1
  (
    cd "$REPO_ROOT"
    FLEET_WORKER_PROFILE_MACHINE="$machine_id" \
      "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { getDeploymentNodeProfile as getNodeProfile } from './packages/brain/src/orchestrator/fleet-node/node-profile.js';

const profile = getNodeProfile(process.env.FLEET_WORKER_PROFILE_MACHINE);
process.stdout.write(profile.runtime_resources.postgres.image_digest);
NODE
  )
}

load_disk_min_free_gib() {
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] || return 1
  (
    cd "$REPO_ROOT"
    FLEET_WORKER_PROFILE_MACHINE="$machine_id" \
      "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { getDeploymentNodeProfile as getNodeProfile } from './packages/brain/src/orchestrator/fleet-node/node-profile.js';

const profile = getNodeProfile(process.env.FLEET_WORKER_PROFILE_MACHINE);
process.stdout.write(String(profile.resources.disk_min_free_gib));
NODE
  )
}

load_worker_bind_host() {
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] || return 1
  (
    cd "$REPO_ROOT"
    FLEET_WORKER_PROFILE_MACHINE="$machine_id" \
      "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { getDeploymentNodeProfile as getNodeProfile } from './packages/brain/src/orchestrator/fleet-node/node-profile.js';

const profile = getNodeProfile(process.env.FLEET_WORKER_PROFILE_MACHINE);
process.stdout.write(profile.worker_bind_host);
NODE
  )
}

load_brain_health_url() {
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] || return 1
  (
    cd "$REPO_ROOT"
    FLEET_WORKER_PROFILE_MACHINE="$machine_id" \
      "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { getDeploymentNodeProfile as getNodeProfile } from './packages/brain/src/orchestrator/fleet-node/node-profile.js';

const profile = getNodeProfile(process.env.FLEET_WORKER_PROFILE_MACHINE);
process.stdout.write(profile.brain_health_url);
NODE
  )
}

run_default_preflight() {
  local service_uid service_gid
  [[ -n "$NODE_EXECUTABLE" && -x "$NODE_EXECUTABLE" ]] \
    || die "prerequisite_node"
  [[ -f "$NODE_PROBE" ]] || die "prerequisite_probe"
  "$ID_COMMAND" -u _cecelia >/dev/null 2>&1 || die "prerequisite_service_user"
  service_uid="$("$ID_COMMAND" -u _cecelia)"
  service_gid="$("$ID_COMMAND" -g _cecelia)"

  PATH="$WORKER_COMMAND_PATH" \
  TMPDIR="$SHARED_TMPDIR" \
  DOCKER_HOST="$WORKER_DOCKER_HOST" \
  CECELIA_CALLBACK_URL="$BRAIN_HEALTH_URL" \
  CECELIA_MACHINE_ID="$machine_id" \
  CECELIA_FLEET_WORKER_HOST="$WORKER_BIND_HOST" \
  CECELIA_FLEET_WORKER_PORT="$WORKER_PORT" \
  CECELIA_RUNNER_DIGEST="$RUNNER_DIGEST" \
  CECELIA_POSTGRES_IMAGE="$POSTGRES_IMAGE" \
  CECELIA_ORBSTACK_HOME="$ORBSTACK_HOME" \
  CECELIA_REPO_ROOT="$WORKTREE_ROOT" \
  CECELIA_FLEET_DATA_ROOT="$FLEET_DATA_ROOT" \
  CECELIA_DRAIN_MARKER="$DRAIN_MARKER" \
    "$NODE_EXECUTABLE" - \
      "$NODE_PROBE" "$RUNNER_DIGEST" "$service_uid" "$service_gid" \
      "$DISK_MIN_FREE_GIB" <<'NODE'
'use strict';

const probePath = process.argv[2];
const expectedDigest = process.argv[3];
const serviceUid = Number(process.argv[4]);
const serviceGid = Number(process.argv[5]);
const diskMinFreeGib = Number(process.argv[6]);
const { probeFleetWorkerHealth } = require(probePath);
const GIB = 1024 ** 3;

try {
  process.setgroups([serviceGid]);
  process.setgid(serviceGid);
  process.setuid(serviceUid);
} catch {
  process.stderr.write('prerequisite_service_user_access\n');
  process.exit(1);
}

probeFleetWorkerHealth({
  diskPaths: [process.env.CECELIA_FLEET_DATA_ROOT, process.env.TMPDIR],
  allowMissingDiskPaths: true,
}).then((report) => {
  const failures = [];
  if (!report || report.orbstack?.version === 'unavailable') failures.push('orbstack');
  if (report?.docker?.available !== true) failures.push('docker');
  if (report?.runner?.image_digest !== expectedDigest) failures.push('runner_digest');
  if (report?.runtime_resources?.postgres?.available !== true) failures.push('postgres');
  if (!Number.isFinite(report?.resources?.disk_free_bytes)
      || report.resources.disk_free_bytes < diskMinFreeGib * GIB
      || !Number.isFinite(report.resources.disk_used_percent)
      || report.resources.disk_used_percent < 0
      || report.resources.disk_used_percent > 100) failures.push('disk');
  if (!Number.isFinite(report?.resources?.memory_bytes)
      || report.resources.memory_bytes < 8 * GIB) failures.push('memory');
  if (report?.worktree?.root_ready !== true) failures.push('repository_access');
  if (report?.container?.probe_succeeded !== true) failures.push('container');
  if (failures.length > 0) {
    process.stderr.write(`prerequisite_${failures[0]}\n`);
    process.exitCode = 1;
  }
}).catch(() => {
  process.stderr.write('prerequisite_probe\n');
  process.exitCode = 1;
});
NODE
}

run_preflight() {
  if [[ "$NODE_PROBE" == "$DEFAULT_NODE_PROBE" ]]; then
    run_default_preflight
  else
    TMPDIR="$SHARED_TMPDIR" "$NODE_PROBE"
  fi
}

run_preflight_with_retry() {
  local attempt output retry_signature status

  if [[ ! "$PREFLIGHT_ATTEMPTS" =~ ^([1-9]|[1-5][0-9]|60)$ ]]; then
    die "preflight_retry_config_invalid"
  fi
  if [[ ! "$PREFLIGHT_RETRY_SECONDS" =~ ^(0|[1-9]|[1-5][0-9]|60)$ ]]; then
    die "preflight_retry_config_invalid"
  fi

  for ((attempt = 1; attempt <= PREFLIGHT_ATTEMPTS; attempt += 1)); do
    if output="$(run_preflight 2>&1)"; then
      [[ -z "$output" ]] || printf '%s\n' "$output"
      return 0
    else
      status=$?
    fi

    retry_signature="${output##*$'\n'}"
    case "$retry_signature" in
      prerequisite_orbstack) ;;
      *)
        printf '%s\n' "$output" >&2
        return "$status"
        ;;
    esac

    if (( attempt == PREFLIGHT_ATTEMPTS )); then
      printf '%s\n' "$output" >&2
      return "$status"
    fi
    "$SLEEP" "$PREFLIGHT_RETRY_SECONDS" \
      || die "preflight_retry_sleep_failed"
  done
}

probe_started_worker_once() {
  local health_host="$WORKER_BIND_HOST"
  [[ "$health_host" != *:* ]] || health_host="[$health_host]"
  local health_url="http://$health_host:$WORKER_PORT/health"
  if [[ -n "$STARTUP_PROBE" ]]; then
    "$STARTUP_PROBE" "$health_url" "$machine_id"
    return
  fi

  FLEET_WORKER_STARTUP_HEALTH_URL="$health_url" \
  FLEET_WORKER_STARTUP_MACHINE="$machine_id" \
    "$NODE_EXECUTABLE" --input-type=module <<'NODE'
import { Buffer } from 'node:buffer';

const MAX_BODY_BYTES = 64 * 1024;
const healthUrl = process.env.FLEET_WORKER_STARTUP_HEALTH_URL;
const machineId = process.env.FLEET_WORKER_STARTUP_MACHINE;

try {
  const response = await fetch(healthUrl, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('startup_health_http');

  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new Error('startup_health_too_large');
  }

  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('startup_health_body_missing');
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error('startup_health_too_large');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }

  const report = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  if (report?.schema_version !== 'fleet-node-health/v1'
      || report?.machine_id !== machineId) {
    throw new Error('startup_health_identity');
  }
} catch {
  process.exitCode = 1;
}
NODE
}

verify_started_generation() {
  local attempt launch_state
  [[ "$STARTUP_ATTEMPTS" =~ ^[0-9]+$ ]] \
    && (( STARTUP_ATTEMPTS >= 1 && STARTUP_ATTEMPTS <= 60 )) \
    || return 1

  for ((attempt = 1; attempt <= STARTUP_ATTEMPTS; attempt += 1)); do
    launch_state="$("$LAUNCHCTL" print "system/$LABEL" 2>/dev/null)" || launch_state=''
    if /usr/bin/grep -Eq \
      'state[[:space:]]*=[[:space:]]*running' <<<"$launch_state" \
      && probe_started_worker_once >/dev/null 2>&1; then
      return 0
    fi
    if (( attempt < STARTUP_ATTEMPTS )); then
      "$SLEEP" 0.5 || return 1
    fi
  done
  return 1
}

has_managed_orbstack_acl() {
  "$ACL_LIST" -lde "$ACL_HOME" 2>/dev/null \
    | /usr/bin/grep -Eq '^[[:space:]]*[0-9]+: user:_cecelia allow search$'
}

has_managed_orbstack_dir_acl() {
  "$ACL_LIST" -lde "$ACL_ORBSTACK_DIR" 2>/dev/null \
    | /usr/bin/grep -Eq '^[[:space:]]*[0-9]+: user:_cecelia allow search$'
}

has_managed_orbstack_run_acl() {
  "$ACL_LIST" -lde "$ACL_RUN_DIR" 2>/dev/null \
    | /usr/bin/grep -Eq '^[[:space:]]*[0-9]+: user:_cecelia allow search$'
}

has_managed_orbstack_socket_acl() {
  "$ACL_LIST" -lde "$DOCKER_SOCKET_TARGET" 2>/dev/null \
    | /usr/bin/grep -Eq \
      '^[[:space:]]*[0-9]+: user:_cecelia allow read,write$'
}

rollback_new_orbstack_socket_acl() {
  if [[ "$SOCKET_ACL_ADDED" == true && "$INSTALL_SUCCEEDED" != true ]]; then
    if ! has_managed_orbstack_socket_acl; then
      SOCKET_ACL_ADDED=false
      return
    fi
    if ! "$CHMOD" -a '_cecelia allow read,write' \
      "$DOCKER_SOCKET_TARGET" >/dev/null 2>&1; then
      echo "docker_socket_acl_rollback_incomplete" >&2
      return 1
    fi
    SOCKET_ACL_ADDED=false
  fi
}

rollback_new_orbstack_run_acl() {
  if [[ "$RUN_DIR_ACL_ADDED" == true && "$INSTALL_SUCCEEDED" != true ]]; then
    if ! has_managed_orbstack_run_acl; then
      RUN_DIR_ACL_ADDED=false
      return
    fi
    if ! "$CHMOD" -a '_cecelia allow search' \
      "$ACL_RUN_DIR" >/dev/null 2>&1; then
      echo "docker_acl_rollback_incomplete" >&2
      return 1
    fi
    RUN_DIR_ACL_ADDED=false
  fi
}

rollback_new_orbstack_dir_acl() {
  if [[ "$ORBSTACK_DIR_ACL_ADDED" == true \
    && "$INSTALL_SUCCEEDED" != true ]]; then
    if ! has_managed_orbstack_dir_acl; then
      ORBSTACK_DIR_ACL_ADDED=false
      return
    fi
    if ! "$CHMOD" -a '_cecelia allow search' \
      "$ACL_ORBSTACK_DIR" >/dev/null 2>&1; then
      echo "docker_acl_rollback_incomplete" >&2
      return 1
    fi
    ORBSTACK_DIR_ACL_ADDED=false
  fi
}

rollback_new_orbstack_acl() {
  if [[ "$ACL_ADDED" == true && "$INSTALL_SUCCEEDED" != true ]]; then
    if ! has_managed_orbstack_acl; then
      ACL_ADDED=false
      return
    fi
    if ! "$CHMOD" -a '_cecelia allow search' "$ACL_HOME" >/dev/null 2>&1; then
      echo "docker_acl_rollback_incomplete" >&2
      return 1
    fi
    ACL_ADDED=false
  fi
}

prepare_orbstack_access() {
  local owner_name

  "$ID_COMMAND" -u _cecelia >/dev/null 2>&1 || die "prerequisite_service_user"
  DOCKER_SOCKET_TARGET="$("$READLINK" "$DOCKER_SOCKET_LINK" 2>/dev/null)" \
    || die "prerequisite_docker_socket"
  case "$DOCKER_SOCKET_TARGET" in
    /Users/*/.orbstack/run/docker.sock) ;;
    *) die "prerequisite_docker_socket_target" ;;
  esac

  ACL_HOME="${DOCKER_SOCKET_TARGET%/.orbstack/run/docker.sock}"
  ACL_ORBSTACK_DIR="$ACL_HOME/.orbstack"
  ACL_RUN_DIR="$ACL_ORBSTACK_DIR/run"
  owner_name="${ACL_HOME#/Users/}"
  if [[ -z "$owner_name" || "$owner_name" == */* || "$owner_name" == '.' \
    || "$owner_name" == '..' || ! "$owner_name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    die "prerequisite_docker_socket_target"
  fi

  if ! has_managed_orbstack_acl; then
    trap cleanup_transaction EXIT
    ACL_ADDED=true
    "$CHMOD" +a '_cecelia allow search' "$ACL_HOME" >/dev/null 2>&1 \
      || die "prerequisite_docker_acl"
  fi

  if ! has_managed_orbstack_dir_acl; then
    trap cleanup_transaction EXIT
    ORBSTACK_DIR_ACL_ADDED=true
    "$CHMOD" +a '_cecelia allow search' \
      "$ACL_ORBSTACK_DIR" >/dev/null 2>&1 \
      || die "prerequisite_docker_acl"
  fi

  if ! has_managed_orbstack_run_acl; then
    trap cleanup_transaction EXIT
    RUN_DIR_ACL_ADDED=true
    "$CHMOD" +a '_cecelia allow search' "$ACL_RUN_DIR" >/dev/null 2>&1 \
      || die "prerequisite_docker_acl"
  fi

  [[ -x "$ACCESS_HELPER_SOURCE" ]] || die "prerequisite_docker_access_helper"
  if has_managed_orbstack_socket_acl; then
    return
  fi

  trap cleanup_transaction EXIT
  SOCKET_ACL_ADDED=true
  FLEET_WORKER_ID="$ID_COMMAND" \
  FLEET_WORKER_READLINK="$READLINK" \
  FLEET_WORKER_STAT="$STAT" \
  FLEET_WORKER_ACL_LIST="$ACL_LIST" \
  FLEET_WORKER_CHMOD="$CHMOD" \
    "$ACCESS_HELPER_SOURCE" \
    || die "prerequisite_docker_socket_acl"
}

render_plist() {
  local target="$1"
  local target_dir temporary line
  local escaped_machine escaped_digest escaped_postgres escaped_bind_host escaped_brain_health
  local escaped_orbstack_home
  local escaped_node escaped_worker
  local escaped_marker escaped_root escaped_token_file escaped_data_root
  local escaped_stdout escaped_stderr

  [[ -f "$TEMPLATE" ]] || die "plist_template_missing"
  [[ -n "$NODE_EXECUTABLE" ]] || die "prerequisite_node"
  [[ -f "$WORKER_SOURCE" && -f "$PROBE_SOURCE" \
    && -f "$WORKSPACE_MANAGER_SOURCE" && -f "$ATTEMPT_RUNNER_SOURCE" \
    && -f "$ORCHESTRATOR_RUNNER_SOURCE" \
    && -f "$ATTEMPT_RESOURCES_SOURCE" \
    && -f "$CREDENTIAL_ENVELOPE_SOURCE" \
    && -f "$GITHUB_CREDENTIAL_ENVELOPE_SOURCE" ]] \
    || die "worker_script_missing"
  target_dir="$(dirname "$target")"
  [[ -d "$target_dir" ]] || die "render_target_parent_missing"
  temporary="$(mktemp "$target_dir/.fleet-worker.plist.XXXXXX")"

  escaped_machine="$(xml_escape "$machine_id")"
  escaped_orbstack_home="$(xml_escape "$ORBSTACK_HOME")"
  escaped_digest="$(xml_escape "$RUNNER_DIGEST")"
  escaped_postgres="$(xml_escape "$POSTGRES_IMAGE")"
  escaped_bind_host="$(xml_escape "$WORKER_BIND_HOST")"
  escaped_brain_health="$(xml_escape "$BRAIN_HEALTH_URL")"
  escaped_node="$(xml_escape "$NODE_EXECUTABLE")"
  escaped_worker="$(xml_escape "$WORKER_SCRIPT")"
  escaped_marker="$(xml_escape "$DRAIN_MARKER")"
  escaped_root="$(xml_escape "$WORKTREE_ROOT")"
  escaped_token_file="$(xml_escape "$WORKER_TOKEN_FILE")"
  escaped_data_root="$(xml_escape "$FLEET_DATA_ROOT")"
  escaped_stdout="$(xml_escape "$LOG_DIR/fleet-worker.stdout.log")"
  escaped_stderr="$(xml_escape "$LOG_DIR/fleet-worker.stderr.log")"

  (
    trap 'rm -f "$temporary"' EXIT
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line//@@MACHINE_ID@@/$escaped_machine}"
      line="${line//@@ORBSTACK_HOME@@/$escaped_orbstack_home}"
      line="${line//@@RUNNER_DIGEST@@/$escaped_digest}"
      line="${line//@@POSTGRES_IMAGE@@/$escaped_postgres}"
      line="${line//@@WORKER_BIND_HOST@@/$escaped_bind_host}"
      line="${line//@@WORKER_PORT@@/$WORKER_PORT}"
      line="${line//@@SHARED_TMPDIR@@/$(xml_escape "$SHARED_TMPDIR")}"
      line="${line//@@BRAIN_HEALTH_URL@@/$escaped_brain_health}"
      line="${line//@@NODE_EXECUTABLE@@/$escaped_node}"
      line="${line//@@WORKER_SCRIPT@@/$escaped_worker}"
      line="${line//@@DRAIN_MARKER@@/$escaped_marker}"
      line="${line//@@REPO_ROOT@@/$escaped_root}"
      line="${line//@@WORKER_TOKEN_FILE@@/$escaped_token_file}"
      line="${line//@@FLEET_DATA_ROOT@@/$escaped_data_root}"
      line="${line//@@STDOUT_LOG@@/$escaped_stdout}"
      line="${line//@@STDERR_LOG@@/$escaped_stderr}"
      printf '%s\n' "$line"
    done < "$TEMPLATE" > "$temporary"

    chmod 0600 "$temporary"
    if [[ -n "$EXISTING_CONFIG_SNAPSHOT" ]]; then
      python3 "$EXISTING_CONFIG_HELPER" merge "$temporary" "$EXISTING_CONFIG_SNAPSHOT" \
        || die "existing_configuration_untrusted"
    fi
    "$MOVE" "$temporary" "$target"
  )
}

render_access_plist() {
  local target="$1"
  local target_dir temporary line
  local escaped_helper escaped_socket escaped_stdout escaped_stderr

  [[ -f "$ACCESS_TEMPLATE" ]] || die "access_plist_template_missing"
  target_dir="$(dirname "$target")"
  [[ -d "$target_dir" ]] || die "render_target_parent_missing"
  temporary="$(mktemp "$target_dir/.fleet-worker-access.plist.XXXXXX")"
  escaped_helper="$(xml_escape "$ACCESS_HELPER")"
  escaped_socket="$(xml_escape "$DOCKER_SOCKET_TARGET")"
  escaped_stdout="$(xml_escape "$LOG_DIR/fleet-worker-docker-access.stdout.log")"
  escaped_stderr="$(xml_escape "$LOG_DIR/fleet-worker-docker-access.stderr.log")"

  (
    trap 'rm -f "$temporary"' EXIT
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line//@@ACCESS_HELPER@@/$escaped_helper}"
      line="${line//@@DOCKER_SOCKET_TARGET@@/$escaped_socket}"
      line="${line//@@ACCESS_STDOUT_LOG@@/$escaped_stdout}"
      line="${line//@@ACCESS_STDERR_LOG@@/$escaped_stderr}"
      printf '%s\n' "$line"
    done < "$ACCESS_TEMPLATE" > "$temporary"
    chmod 0644 "$temporary"
    "$MOVE" "$temporary" "$target"
  )
}

cleanup_transaction() {
  local staged module
  for staged in "${STAGED_AUXILIARY_FILES[@]}"; do
    [[ -z "$staged" ]] || rm -f "$staged"
  done
  [[ -z "$EXISTING_CONFIG_SNAPSHOT" ]] || rm -f "$EXISTING_CONFIG_SNAPSHOT"
  [[ -z "$STAGED_CODING_PROFILE" ]] || rm -f "$STAGED_CODING_PROFILE"
  [[ -z "$STAGED_WORKER" ]] || rm -f "$STAGED_WORKER"
  [[ -z "$STAGED_PROBE" ]] || rm -f "$STAGED_PROBE"
  [[ -z "$STAGED_PROFILE_REGISTRY" ]] || rm -f "$STAGED_PROFILE_REGISTRY"
  [[ -z "$STAGED_LOCAL_RESOURCE_ADMISSION" ]] || rm -f "$STAGED_LOCAL_RESOURCE_ADMISSION"
  [[ -z "$STAGED_SCRIPT_RUNNER" ]] || rm -f "$STAGED_SCRIPT_RUNNER"
  [[ -z "$STAGED_SCRIPT_DOCKER" ]] || rm -f "$STAGED_SCRIPT_DOCKER"
  [[ -z "$STAGED_RESOURCE_POLICY" ]] || rm -f "$STAGED_RESOURCE_POLICY"
  [[ -z "$STAGED_CONTAINER_IDENTITY" ]] || rm -f "$STAGED_CONTAINER_IDENTITY"
  [[ -z "$STAGED_WORKSPACE_MANAGER" ]] || rm -f "$STAGED_WORKSPACE_MANAGER"
  [[ -z "$STAGED_ATTEMPT_RUNNER" ]] || rm -f "$STAGED_ATTEMPT_RUNNER"
  [[ -z "$STAGED_ORCHESTRATOR_RUNNER" ]] || rm -f "$STAGED_ORCHESTRATOR_RUNNER"
  [[ -z "$STAGED_ATTEMPT_RESOURCES" ]] || rm -f "$STAGED_ATTEMPT_RESOURCES"
  [[ -z "$STAGED_CREDENTIAL_ENVELOPE" ]] || rm -f "$STAGED_CREDENTIAL_ENVELOPE"
  [[ -z "$STAGED_GITHUB_CREDENTIAL_ENVELOPE" ]] \
    || rm -f "$STAGED_GITHUB_CREDENTIAL_ENVELOPE"
  [[ -z "$STAGED_PLIST" ]] || rm -f "$STAGED_PLIST"
  [[ -z "$STAGED_ACCESS_HELPER" ]] || rm -f "$STAGED_ACCESS_HELPER"
  [[ -z "$STAGED_ACCESS_PLIST" ]] || rm -f "$STAGED_ACCESS_PLIST"
  if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
    for module in "${AUXILIARY_FILES[@]}"; do rm -f "$BACKUP_DIR/$module"; done
    rm -f \
      "$BACKUP_DIR/worker" \
      "$BACKUP_DIR/coding-launcher.json" \
      "$BACKUP_DIR/probe" \
      "$BACKUP_DIR/fleet-node-profiles" \
      "$BACKUP_DIR/local-resource-admission" \
      "$BACKUP_DIR/script-runner" \
      "$BACKUP_DIR/script-docker" \
      "$BACKUP_DIR/resource-policy" \
      "$BACKUP_DIR/container-identity" \
      "$BACKUP_DIR/workspace-manager" \
      "$BACKUP_DIR/attempt-runner" \
      "$BACKUP_DIR/orchestrator-runner" \
      "$BACKUP_DIR/attempt-resources" \
      "$BACKUP_DIR/credential-envelope" \
      "$BACKUP_DIR/github-credential-envelope" \
      "$BACKUP_DIR/plist" \
      "$BACKUP_DIR/access-helper" \
      "$BACKUP_DIR/access-plist"
    rmdir "$BACKUP_DIR" 2>/dev/null || true
  fi
  [[ -z "$LOCK_DIR" ]] || rmdir "$LOCK_DIR" 2>/dev/null || true
  rollback_new_orbstack_socket_acl || true
  rollback_new_orbstack_run_acl || true
  rollback_new_orbstack_dir_acl || true
  rollback_new_orbstack_acl || true
}

prepare_transaction_paths() {
  local runtime_parent candidate_lock index

  [[ ! -L "$RUNTIME_DIR" ]] || die "runtime_path_invalid"
  runtime_parent="$(dirname "$RUNTIME_DIR")"
  mkdir -p "$RUNTIME_DIR"
  chmod 0755 "$runtime_parent" "$RUNTIME_DIR"
  candidate_lock="$INSTALL_DIR/.fleet-worker.install.lock"
  mkdir "$candidate_lock" 2>/dev/null || die "install_locked"
  LOCK_DIR="$candidate_lock"
  trap cleanup_transaction EXIT
  BACKUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fleet-worker-backup.XXXXXX")"
  STAGED_WORKER="$(mktemp "$RUNTIME_DIR/.fleet-worker.cjs.XXXXXX")"
  STAGED_PROBE="$(mktemp "$RUNTIME_DIR/.node-probe.cjs.XXXXXX")"
  STAGED_PROFILE_REGISTRY="$(mktemp "$RUNTIME_DIR/.fleet-node-profiles.json.XXXXXX")"
  STAGED_LOCAL_RESOURCE_ADMISSION="$(mktemp "$RUNTIME_DIR/.local-resource-admission.cjs.XXXXXX")"
  STAGED_SCRIPT_RUNNER="$(mktemp "$RUNTIME_DIR/.script-runner.cjs.XXXXXX")"
  STAGED_SCRIPT_DOCKER="$(mktemp "$RUNTIME_DIR/.script-docker.cjs.XXXXXX")"
  STAGED_RESOURCE_POLICY="$(mktemp "$RUNTIME_DIR/.attempt-resource-policy.cjs.XXXXXX")"
  STAGED_CONTAINER_IDENTITY="$(mktemp "$RUNTIME_DIR/.attempt-container-identity.cjs.XXXXXX")"
  for index in "${!AUXILIARY_FILES[@]}"; do
    STAGED_AUXILIARY_FILES[$index]="$(mktemp "$RUNTIME_DIR/.${AUXILIARY_FILES[$index]}.XXXXXX")"
  done
  STAGED_WORKSPACE_MANAGER="$(
    mktemp "$RUNTIME_DIR/.workspace-manager.cjs.XXXXXX"
  )"
  STAGED_ATTEMPT_RUNNER="$(mktemp "$RUNTIME_DIR/.attempt-runner.cjs.XXXXXX")"
  STAGED_ORCHESTRATOR_RUNNER="$(
    mktemp "$RUNTIME_DIR/.orchestrator-runner.cjs.XXXXXX"
  )"
  STAGED_ATTEMPT_RESOURCES="$(mktemp "$RUNTIME_DIR/.attempt-resources.cjs.XXXXXX")"
  STAGED_CREDENTIAL_ENVELOPE="$(
    mktemp "$RUNTIME_DIR/.credential-envelope.cjs.XXXXXX"
  )"
  STAGED_GITHUB_CREDENTIAL_ENVELOPE="$(
    mktemp "$RUNTIME_DIR/.github-credential-envelope.cjs.XXXXXX"
  )"
  STAGED_PLIST="$(mktemp "$INSTALL_DIR/.fleet-worker.plist.XXXXXX")"
  STAGED_ACCESS_HELPER="$(mktemp "$RUNTIME_DIR/.docker-access.sh.XXXXXX")"
  STAGED_ACCESS_PLIST="$(
    mktemp "$INSTALL_DIR/.fleet-worker-docker-access.plist.XXXXXX"
  )"
}

stage_generation() {
  local index
  for index in "${!AUXILIARY_FILES[@]}"; do
    cp "$SCRIPT_DIR/${AUXILIARY_FILES[$index]}" "${STAGED_AUXILIARY_FILES[$index]}"
    mode=0644
    [[ "${AUXILIARY_FILES[$index]}" != coding-poteto.cjs ]] || mode=0755
    chmod "$mode" "${STAGED_AUXILIARY_FILES[$index]}"
  done
  cp "$WORKER_SOURCE" "$STAGED_WORKER"
  cp "$PROBE_SOURCE" "$STAGED_PROBE"
  cp "$PROFILE_REGISTRY_SOURCE" "$STAGED_PROFILE_REGISTRY"
  chmod 0644 "$STAGED_PROFILE_REGISTRY"
  cp "$LOCAL_RESOURCE_ADMISSION_SOURCE" "$STAGED_LOCAL_RESOURCE_ADMISSION"
  cp "$SCRIPT_RUNNER_SOURCE" "$STAGED_SCRIPT_RUNNER"
  cp "$SCRIPT_DOCKER_SOURCE" "$STAGED_SCRIPT_DOCKER"
  cp "$RESOURCE_POLICY_SOURCE" "$STAGED_RESOURCE_POLICY"
  cp "$CONTAINER_IDENTITY_SOURCE" "$STAGED_CONTAINER_IDENTITY"
  chmod 0644 "$STAGED_RESOURCE_POLICY"
  chmod 0644 "$STAGED_CONTAINER_IDENTITY"
  chmod 0644 "$STAGED_LOCAL_RESOURCE_ADMISSION"
  chmod 0644 "$STAGED_SCRIPT_RUNNER"
  chmod 0644 "$STAGED_SCRIPT_DOCKER"
  cp "$WORKSPACE_MANAGER_SOURCE" "$STAGED_WORKSPACE_MANAGER"
  cp "$ATTEMPT_RUNNER_SOURCE" "$STAGED_ATTEMPT_RUNNER"
  cp "$ORCHESTRATOR_RUNNER_SOURCE" "$STAGED_ORCHESTRATOR_RUNNER"
  cp "$ATTEMPT_RESOURCES_SOURCE" "$STAGED_ATTEMPT_RESOURCES"
  cp "$CREDENTIAL_ENVELOPE_SOURCE" "$STAGED_CREDENTIAL_ENVELOPE"
  cp "$GITHUB_CREDENTIAL_ENVELOPE_SOURCE" "$STAGED_GITHUB_CREDENTIAL_ENVELOPE"
  cp "$ACCESS_HELPER_SOURCE" "$STAGED_ACCESS_HELPER"
  chmod 0755 "$STAGED_WORKER"
  chmod 0644 "$STAGED_PROBE"
  chmod 0644 \
    "$STAGED_WORKSPACE_MANAGER" \
    "$STAGED_ATTEMPT_RUNNER" \
    "$STAGED_ORCHESTRATOR_RUNNER" \
    "$STAGED_ATTEMPT_RESOURCES" \
    "$STAGED_CREDENTIAL_ENVELOPE" \
    "$STAGED_GITHUB_CREDENTIAL_ENVELOPE"
  chmod 0755 "$STAGED_ACCESS_HELPER"
  render_plist "$STAGED_PLIST"
  render_access_plist "$STAGED_ACCESS_PLIST"
  "$PLUTIL" -lint "$STAGED_PLIST" >/dev/null 2>&1 \
    || die "plist_validation_failed"
  "$PLUTIL" -lint "$STAGED_ACCESS_PLIST" >/dev/null 2>&1 \
    || die "access_plist_validation_failed"
}

stage_primary_coding_profile() {
  local profile_mode index
  [[ "$machine_id" == 'us-mac-m4' ]] || return 0
  profile_mode="$(python3 "$EXISTING_CONFIG_HELPER" coding-profile-mode \
    "$CODING_LAUNCHER_PROFILE" "$DEFAULT_CODING_PROFILE" "$CODING_LAUNCHER" "$SYSTEM_ROOT")" \
    || die "coding_launcher_profile_untrusted"
  [[ "$profile_mode" == 'managed' ]] || return 0
  for index in "${!AUXILIARY_FILES[@]}"; do
    [[ "${AUXILIARY_FILES[$index]}" == 'coding-poteto.cjs' ]] && break
  done
  [[ "${AUXILIARY_FILES[$index]}" == 'coding-poteto.cjs' ]] || die "coding_launcher_release_unverified"
  STAGED_CODING_PROFILE="$(mktemp "$(dirname "$CODING_LAUNCHER_PROFILE")/.coding-launcher.json.XXXXXX")"
  CODING_RELEASE_SHA="$(python3 "$EXISTING_CONFIG_HELPER" coding-profile-stage \
    "$CODING_LAUNCHER_PROFILE" "$CODING_LAUNCHER" "${STAGED_AUXILIARY_FILES[$index]}" "$STAGED_CODING_PROFILE" \
    "$SYSTEM_ROOT" "$REPO_ROOT" "${FLEET_WORKER_RELEASE_BUNDLE:-}" "${FLEET_WORKER_RELEASE_REPOSITORY:-}")" \
    || die "coding_launcher_profile_untrusted"
  prior_coding_profile_mode="$(snapshot_file "$CODING_LAUNCHER_PROFILE" "$BACKUP_DIR/coding-launcher.json")"
  chmod "$prior_coding_profile_mode" "$STAGED_CODING_PROFILE"
}

stop_worker_for_coding_upgrade() {
  local attempt
  [[ "$STARTUP_ATTEMPTS" =~ ^[0-9]+$ ]] \
    && (( STARTUP_ATTEMPTS >= 1 && STARTUP_ATTEMPTS <= 60 )) \
    || die "startup_attempts_invalid"
  "$LAUNCHCTL" bootout "system/$LABEL" >/dev/null 2>&1 || true
  for ((attempt = 1; attempt <= STARTUP_ATTEMPTS; attempt += 1)); do
    if ! "$LAUNCHCTL" print "system/$LABEL" >/dev/null 2>&1; then
      return 0
    fi
    if (( attempt < STARTUP_ATTEMPTS )); then
      "$SLEEP" 1
    fi
  done

  # No files have been placed. Recover the prior service from its untouched
  # plist if the asynchronous stop finally took effect during the timeout.
  if ! "$LAUNCHCTL" print "system/$LABEL" >/dev/null 2>&1; then
    "$LAUNCHCTL" bootstrap system "$installed_plist" >/dev/null 2>&1 \
      || die "coding_launcher_worker_stop_recovery_unconfirmed"
  fi
  "$LAUNCHCTL" kickstart -k "system/$LABEL" >/dev/null 2>&1 || true
  "$LAUNCHCTL" print "system/$LABEL" >/dev/null 2>&1 && verify_started_generation \
    || die "coding_launcher_worker_stop_recovery_unconfirmed"
  die "coding_launcher_worker_stop_unconfirmed"
}

file_mode() {
  case "$(uname -s)" in
    Darwin) stat -f '%Lp' "$1" ;;
    Linux) stat -c '%a' "$1" ;;
    *) return 1 ;;
  esac
}

validate_worker_token_file() {
  local mode
  [[ -f "$WORKER_TOKEN_FILE" && ! -L "$WORKER_TOKEN_FILE" ]] \
    || die "worker_token_file_missing"
  mode="$(file_mode "$WORKER_TOKEN_FILE")" || die "worker_token_file_invalid"
  case "$mode" in
    400|600) ;;
    *) die "worker_token_file_permissions" ;;
  esac
  [[ "$(tr -d '\r\n' < "$WORKER_TOKEN_FILE" | wc -c | tr -d ' ')" -ge 32 ]] \
    || die "worker_token_file_invalid"
}

validate_worker_data_root_path() {
  local managed_parent="$SYSTEM_ROOT/var/lib/cecelia"
  local remaining
  local component
  local candidate
  case "$FLEET_DATA_ROOT" in
    "$managed_parent"/*) ;;
    *) die "worker_data_root_invalid" ;;
  esac
  [[ "$FLEET_DATA_ROOT" != "$managed_parent/" ]] \
    || die "worker_data_root_invalid"
  case "$FLEET_DATA_ROOT" in
    *'//'*) die "worker_data_root_invalid" ;;
    *'/./'*|*'/../'*|*'/.'|*'/..') die "worker_data_root_invalid" ;;
    */) die "worker_data_root_invalid" ;;
  esac
  [[ ! -L "$managed_parent" ]] || die "worker_data_root_invalid"
  remaining="${FLEET_DATA_ROOT#"$managed_parent"/}"
  candidate="$managed_parent"
  while [[ -n "$remaining" ]]; do
    component="${remaining%%/*}"
    candidate="$candidate/$component"
    [[ ! -L "$candidate" ]] || die "worker_data_root_invalid"
    if [[ "$remaining" == */* ]]; then
      remaining="${remaining#*/}"
    else
      remaining=''
    fi
  done
}

prepare_worker_data_root() {
  local data_parent
  validate_worker_data_root_path
  data_parent="$(dirname "$FLEET_DATA_ROOT")"
  [[ ! -L "$data_parent" && ! -L "$FLEET_DATA_ROOT" ]] \
    || die "worker_data_root_invalid"
  mkdir -p "$data_parent" "$FLEET_DATA_ROOT"
  [[ -d "$FLEET_DATA_ROOT" ]] || die "worker_data_root_invalid"
  "$CHMOD" 0700 "$FLEET_DATA_ROOT"
  "$CHOWN" _cecelia:_cecelia "$FLEET_DATA_ROOT"
  "$CHOWN" _cecelia:_cecelia "$WORKER_TOKEN_FILE"
}

prepare_shared_tmpdir() {
  local shared_parent="$SYSTEM_ROOT/Users/Shared"

  [[ "$SHARED_TMPDIR" == "$shared_parent/cecelia-fleet-tmp" ]] \
    || die "shared_tmpdir_invalid"
  [[ ! -L "$shared_parent" && ! -L "$SHARED_TMPDIR" ]] \
    || die "shared_tmpdir_invalid"
  mkdir -p "$shared_parent" "$SHARED_TMPDIR"
  [[ -d "$SHARED_TMPDIR" && ! -L "$SHARED_TMPDIR" ]] \
    || die "shared_tmpdir_invalid"
  "$CHMOD" 0755 "$SHARED_TMPDIR"
  "$CHOWN" _cecelia:_cecelia "$SHARED_TMPDIR"
}

snapshot_file() {
  local source="$1"
  local backup="$2"

  [[ ! -L "$source" ]] || die "install_path_invalid"
  if [[ -e "$source" ]]; then
    [[ -f "$source" ]] || die "install_path_invalid"
    cp "$source" "$backup"
    file_mode "$source"
  else
    printf 'absent'
  fi
}

restore_file() {
  local target="$1"
  local backup="$2"
  local mode="$3"
  local temporary

  if [[ "$mode" == 'absent' ]]; then
    rm -f "$target"
    return
  fi

  temporary="$(mktemp "$(dirname "$target")/.fleet-worker.rollback.XXXXXX")" \
    || return 1
  if ! cp "$backup" "$temporary" || ! chmod "$mode" "$temporary"; then
    rm -f "$temporary"
    return 1
  fi
  "$MOVE" "$temporary" "$target"
}

prepare_logs() {
  local stdout_log="$LOG_DIR/fleet-worker.stdout.log"
  local stderr_log="$LOG_DIR/fleet-worker.stderr.log"
  local access_stdout_log="$LOG_DIR/fleet-worker-docker-access.stdout.log"
  local access_stderr_log="$LOG_DIR/fleet-worker-docker-access.stderr.log"

  [[ ! -L "$LOG_DIR" ]] || die "log_path_invalid"
  mkdir -p "$LOG_DIR"
  chmod 0755 "$LOG_DIR"
  [[ ! -L "$stdout_log" && ! -L "$stderr_log" \
    && ! -L "$access_stdout_log" && ! -L "$access_stderr_log" ]] \
    || die "log_path_invalid"
  [[ ! -e "$stdout_log" || -f "$stdout_log" ]] || die "log_path_invalid"
  [[ ! -e "$stderr_log" || -f "$stderr_log" ]] || die "log_path_invalid"
  [[ ! -e "$access_stdout_log" || -f "$access_stdout_log" ]] \
    || die "log_path_invalid"
  [[ ! -e "$access_stderr_log" || -f "$access_stderr_log" ]] \
    || die "log_path_invalid"
  touch "$stdout_log" "$stderr_log" "$access_stdout_log" "$access_stderr_log"
  chmod 0640 \
    "$stdout_log" \
    "$stderr_log" \
    "$access_stdout_log" \
    "$access_stderr_log"
  if [[ "$(/usr/bin/id -u)" == '0' ]]; then
    "$CHOWN" _cecelia "$stdout_log" "$stderr_log"
    "$CHOWN" root:wheel "$access_stdout_log" "$access_stderr_log"
  fi
}

[[ $# -ge 1 && $# -le 4 ]] || { usage; exit 64; }
machine_id="$1"
shift
require_machine "$machine_id"

mode='dry-run'
render_target=''
if [[ $# -gt 0 ]]; then
  case "$1" in
    --apply)
      if [[ $# -eq 3 && "$2" == '--restore-canonical-runner' ]]; then
        canonical_expected="$3"
        [[ "$machine_id" == 'xian-mac-m4' && "$canonical_expected" =~ ^[a-f0-9]{64}$ ]] \
          || die "canonical_runner_request_invalid"
      else
        [[ $# -eq 1 ]] || { usage; exit 64; }
      fi
      mode='apply'
      ;;
    --render-to)
      [[ $# -eq 2 && -n "$2" ]] || { usage; exit 64; }
      mode='render'
      render_target="$2"
      ;;
    *)
      usage
      exit 64
      ;;
  esac
fi

# 自测出口：只回答 ORBSTACK_HOME 推导结果，不做任何安装动作（供行为测试注入 mock stat 验证推导链）
if [[ "${FLEET_WORKER_PRINT_ORBSTACK_HOME:-}" == '1' ]]; then
  printf '%s\n' "$ORBSTACK_HOME"
  exit 0
fi

if [[ "$mode" == 'dry-run' ]]; then
  echo "dry-run: would validate and install system/$LABEL for $machine_id"
  exit 0
fi

if ! RUNNER_DIGEST="$(load_runner_digest)"; then
  die "node_profile_unavailable"
fi
CANONICAL_RUNNER_DIGEST="$RUNNER_DIGEST"
if ! POSTGRES_IMAGE="$(load_postgres_image)"; then
  die "node_profile_unavailable"
fi
if ! DISK_MIN_FREE_GIB="$(load_disk_min_free_gib)" \
  || [[ ! "$DISK_MIN_FREE_GIB" =~ ^[1-9][0-9]*$ ]]; then
  die "node_profile_unavailable"
fi
if ! WORKER_BIND_HOST="$(load_worker_bind_host)"; then
  die "node_profile_unavailable"
fi
if ! BRAIN_HEALTH_URL="$(load_brain_health_url)"; then
  die "node_profile_unavailable"
fi

if [[ "$mode" == 'apply' && "$("$ID_COMMAND" -u)" != '0' ]]; then
  die "root_required" 77
fi
if [[ -n "$canonical_expected" ]]; then
  python3 "$EXISTING_CONFIG_HELPER" canonical-install-guard "$machine_id" \
    || die "canonical_runner_owner_unconfirmed"
fi

installed_plist="$INSTALL_DIR/$LABEL.plist"
installed_access_plist="$INSTALL_DIR/$ACCESS_LABEL.plist"
if [[ "$mode" == 'apply' ]]; then
  [[ ! -L "$INSTALL_DIR" && ! -L "$installed_plist" \
    && ! -L "$installed_access_plist" ]] || die "install_path_invalid"
  if [[ -e "$installed_plist" ]]; then
    EXISTING_CONFIG_SNAPSHOT="$(mktemp "${TMPDIR:-/tmp}/fleet-worker-config.XXXXXX")"
    chmod 0600 "$EXISTING_CONFIG_SNAPSHOT"
    trap cleanup_transaction EXIT
    if ! existing_settings="$(python3 "$EXISTING_CONFIG_HELPER" snapshot \
      "$installed_plist" "$machine_id" "$RUNTIME_DIR" "$EXISTING_CONFIG_SNAPSHOT")"; then
      die "existing_configuration_untrusted"
    fi
    while IFS=$'\t' read -r setting value; do
      case "$setting" in
        WORKER_BIND_HOST) WORKER_BIND_HOST="$value" ;;
        WORKER_PORT) WORKER_PORT="$value" ;;
        WORKER_TOKEN_FILE) WORKER_TOKEN_FILE="$value" ;;
        FLEET_DATA_ROOT) FLEET_DATA_ROOT="$value" ;;
        WORKTREE_ROOT) WORKTREE_ROOT="$value" ;;
        ORBSTACK_HOME) ORBSTACK_HOME="$value" ;;
        BRAIN_HEALTH_URL) BRAIN_HEALTH_URL="$value" ;;
        RUNNER_DIGEST) RUNNER_DIGEST="$value" ;;
        POSTGRES_IMAGE) POSTGRES_IMAGE="$value" ;;
        DRAIN_MARKER) DRAIN_MARKER="$value" ;;
        SHARED_TMPDIR) SHARED_TMPDIR="$value" ;;
        WORKER_DOCKER_HOST) WORKER_DOCKER_HOST="$value" ;;
        CODING_LAUNCHER_PROFILE) CODING_LAUNCHER_PROFILE="$value" ;;
        WORKER_COMMAND_PATH) WORKER_COMMAND_PATH="$value" ;;
        NODE_EXECUTABLE) NODE_EXECUTABLE="$value" ;;
        *) die "existing_configuration_untrusted" ;;
      esac
    done <<< "$existing_settings"
    unset existing_settings setting value
    if [[ -n "$canonical_expected" ]]; then
      if ! canonical_setting="$(python3 "$EXISTING_CONFIG_HELPER" canonical-runner \
        "$EXISTING_CONFIG_SNAPSHOT" "$canonical_expected")"; then
        die "canonical_runner_configuration_changed"
      fi
      [[ "$canonical_setting" == $'RUNNER_DIGEST\t'"$CANONICAL_RUNNER_DIGEST" ]] \
        || die "canonical_runner_baseline_mismatch"
      RUNNER_DIGEST="$CANONICAL_RUNNER_DIGEST"
      unset canonical_setting
    fi
  elif [[ -n "$canonical_expected" ]]; then
    die "canonical_runner_existing_node_required"
  fi
fi

validate_worker_data_root_path
if [[ "$mode" == 'apply' ]]; then
  prepare_orbstack_access
  # The disposable bind-mount probe runs as _cecelia. Create its canonical,
  # OrbStack-shareable TMPDIR before preflight instead of inheriting the
  # invoking administrator's private /var/folders path.
  prepare_shared_tmpdir
fi
run_preflight_with_retry
validate_worker_token_file
if [[ "$mode" == 'apply' ]]; then
  prepare_worker_data_root
fi

if [[ "$mode" == 'render' ]]; then
  render_plist "$render_target"
  echo "rendered: $render_target"
  exit 0
fi

installed_plist="$INSTALL_DIR/$LABEL.plist"
installed_access_plist="$INSTALL_DIR/$ACCESS_LABEL.plist"
[[ ! -L "$INSTALL_DIR" && ! -L "$installed_plist" \
  && ! -L "$installed_access_plist" ]] || die "install_path_invalid"
prior_files_complete=false
if [[ -f "$installed_plist" && ! -L "$installed_plist" \
    && -f "$WORKER_SCRIPT" && ! -L "$WORKER_SCRIPT" \
    && -f "$RUNTIME_DIR/node-probe.cjs" \
    && ! -L "$RUNTIME_DIR/node-probe.cjs" \
    && -f "$ATTEMPT_RESOURCES_SCRIPT" \
    && ! -L "$ATTEMPT_RESOURCES_SCRIPT" \
    && -f "$CREDENTIAL_ENVELOPE_SCRIPT" \
    && ! -L "$CREDENTIAL_ENVELOPE_SCRIPT" \
    && -f "$GITHUB_CREDENTIAL_ENVELOPE_SCRIPT" \
    && ! -L "$GITHUB_CREDENTIAL_ENVELOPE_SCRIPT" ]]; then
  prior_files_complete=true
fi
prior_access_files_complete=false
if [[ -f "$installed_access_plist" && ! -L "$installed_access_plist" \
  && -f "$ACCESS_HELPER" && ! -L "$ACCESS_HELPER" ]]; then
  prior_access_files_complete=true
fi
prior_service_loaded=false
if "$LAUNCHCTL" print "system/$LABEL" >/dev/null 2>&1; then
  prior_service_loaded=true
fi
prior_access_service_loaded=false
if "$LAUNCHCTL" print "system/$ACCESS_LABEL" >/dev/null 2>&1; then
  prior_access_service_loaded=true
fi
if [[ "$prior_service_loaded" == true && "$prior_files_complete" != true ]]; then
  die "prior_service_state_invalid"
fi
if [[ "$prior_access_service_loaded" == true \
  && "$prior_access_files_complete" != true ]]; then
  die "prior_access_service_state_invalid"
fi

mkdir -p "$INSTALL_DIR"
prepare_logs
prepare_transaction_paths
stage_generation
stage_primary_coding_profile

for index in "${!AUXILIARY_FILES[@]}"; do
  module="${AUXILIARY_FILES[$index]}"
  PRIOR_AUXILIARY_MODES[$index]="$(snapshot_file "$RUNTIME_DIR/$module" "$BACKUP_DIR/$module")"
done
prior_worker_mode="$(snapshot_file "$WORKER_SCRIPT" "$BACKUP_DIR/worker")"
prior_profile_registry_mode="$(snapshot_file "$PROFILE_REGISTRY_SCRIPT" "$BACKUP_DIR/fleet-node-profiles")"
prior_local_resource_admission_mode="$(snapshot_file "$LOCAL_RESOURCE_ADMISSION_SCRIPT" "$BACKUP_DIR/local-resource-admission")"
prior_script_runner_mode="$(snapshot_file "$SCRIPT_RUNNER_SCRIPT" "$BACKUP_DIR/script-runner")"
prior_script_docker_mode="$(snapshot_file "$SCRIPT_DOCKER_SCRIPT" "$BACKUP_DIR/script-docker")"
prior_resource_policy_mode="$(snapshot_file "$RESOURCE_POLICY_SCRIPT" "$BACKUP_DIR/resource-policy")"
prior_container_identity_mode="$(snapshot_file "$CONTAINER_IDENTITY_SCRIPT" "$BACKUP_DIR/container-identity")"
prior_probe_mode="$(
  snapshot_file "$RUNTIME_DIR/node-probe.cjs" "$BACKUP_DIR/probe"
)"
prior_workspace_manager_mode="$(
  snapshot_file "$WORKSPACE_MANAGER_SCRIPT" "$BACKUP_DIR/workspace-manager"
)"
prior_attempt_runner_mode="$(
  snapshot_file "$ATTEMPT_RUNNER_SCRIPT" "$BACKUP_DIR/attempt-runner"
)"
prior_orchestrator_runner_mode="$(
  snapshot_file "$ORCHESTRATOR_RUNNER_SCRIPT" "$BACKUP_DIR/orchestrator-runner"
)"
prior_attempt_resources_mode="$(
  snapshot_file "$ATTEMPT_RESOURCES_SCRIPT" "$BACKUP_DIR/attempt-resources"
)"
prior_credential_envelope_mode="$(
  snapshot_file "$CREDENTIAL_ENVELOPE_SCRIPT" "$BACKUP_DIR/credential-envelope"
)"
prior_github_credential_envelope_mode="$(
  snapshot_file \
    "$GITHUB_CREDENTIAL_ENVELOPE_SCRIPT" \
    "$BACKUP_DIR/github-credential-envelope"
)"
prior_plist_mode="$(snapshot_file "$installed_plist" "$BACKUP_DIR/plist")"
prior_access_helper_mode="$(
  snapshot_file "$ACCESS_HELPER" "$BACKUP_DIR/access-helper"
)"
prior_access_plist_mode="$(
  snapshot_file "$installed_access_plist" "$BACKUP_DIR/access-plist"
)"

if [[ -n "$EXISTING_CONFIG_SNAPSHOT" ]]; then
  python3 "$EXISTING_CONFIG_HELPER" check "$installed_plist" "$EXISTING_CONFIG_SNAPSHOT" \
    || die "existing_configuration_untrusted"
fi

if [[ -n "$STAGED_CODING_PROFILE" ]]; then
  cmp -s "$CODING_LAUNCHER_PROFILE" "$BACKUP_DIR/coding-launcher.json" \
    && cmp -s "$CODING_LAUNCHER" "$BACKUP_DIR/coding-poteto.cjs" \
    || die "coding_launcher_changed_before_install"
  if [[ "$prior_service_loaded" == true ]]; then
    stop_worker_for_coding_upgrade
  fi
fi

if [[ "$prior_access_service_loaded" == true ]]; then
  "$LAUNCHCTL" bootout "system/$ACCESS_LABEL" >/dev/null 2>&1 || true
fi
if [[ "$prior_service_loaded" == true && -z "$STAGED_CODING_PROFILE" ]]; then
  "$LAUNCHCTL" bootout "system/$LABEL" >/dev/null 2>&1 || true
fi

placement_ok=true
for index in "${!AUXILIARY_FILES[@]}"; do
  [[ "$placement_ok" != true ]] || "$MOVE" "${STAGED_AUXILIARY_FILES[$index]}" \
    "$RUNTIME_DIR/${AUXILIARY_FILES[$index]}" || placement_ok=false
done
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_PROBE" "$RUNTIME_DIR/node-probe.cjs" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_PROFILE_REGISTRY" "$PROFILE_REGISTRY_SCRIPT" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_LOCAL_RESOURCE_ADMISSION" "$LOCAL_RESOURCE_ADMISSION_SCRIPT" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_SCRIPT_RUNNER" "$SCRIPT_RUNNER_SCRIPT" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_SCRIPT_DOCKER" "$SCRIPT_DOCKER_SCRIPT" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_RESOURCE_POLICY" "$RESOURCE_POLICY_SCRIPT" || placement_ok=false
[[ "$placement_ok" != true ]] || "$MOVE" "$STAGED_CONTAINER_IDENTITY" "$CONTAINER_IDENTITY_SCRIPT" || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_WORKSPACE_MANAGER" "$WORKSPACE_MANAGER_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_ATTEMPT_RUNNER" "$ATTEMPT_RUNNER_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_ORCHESTRATOR_RUNNER" "$ORCHESTRATOR_RUNNER_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_ATTEMPT_RESOURCES" "$ATTEMPT_RESOURCES_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_CREDENTIAL_ENVELOPE" "$CREDENTIAL_ENVELOPE_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" \
    "$STAGED_GITHUB_CREDENTIAL_ENVELOPE" \
    "$GITHUB_CREDENTIAL_ENVELOPE_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_WORKER" "$WORKER_SCRIPT" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_ACCESS_HELPER" "$ACCESS_HELPER" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_ACCESS_PLIST" "$installed_access_plist" \
  || placement_ok=false
[[ "$placement_ok" == false ]] \
  || "$MOVE" "$STAGED_PLIST" "$installed_plist" \
  || placement_ok=false

if [[ "$placement_ok" == true && -n "$STAGED_CODING_PROFILE" ]]; then
  "$MOVE" "$STAGED_CODING_PROFILE" "$CODING_LAUNCHER_PROFILE" \
    && python3 "$EXISTING_CONFIG_HELPER" coding-profile-verify \
      "$CODING_LAUNCHER_PROFILE" "$CODING_LAUNCHER" "$CODING_RELEASE_SHA" "$SYSTEM_ROOT" \
    || placement_ok=false
fi

launch_ok="$placement_ok"
if [[ "$launch_ok" == true ]]; then
  "$LAUNCHCTL" bootstrap system "$installed_access_plist" >/dev/null 2>&1 \
    || launch_ok=false
fi
if [[ "$launch_ok" == true ]]; then
  "$LAUNCHCTL" kickstart -k "system/$ACCESS_LABEL" >/dev/null 2>&1 \
    || launch_ok=false
fi
if [[ "$launch_ok" == true ]]; then
  "$LAUNCHCTL" bootstrap system "$installed_plist" >/dev/null 2>&1 \
    || launch_ok=false
fi
if [[ "$launch_ok" == true ]]; then
  "$LAUNCHCTL" kickstart -k "system/$LABEL" >/dev/null 2>&1 \
    || launch_ok=false
fi
if [[ "$launch_ok" == true ]]; then
  verify_started_generation || launch_ok=false
fi

if [[ "$launch_ok" != true ]]; then
  "$LAUNCHCTL" bootout "system/$ACCESS_LABEL" >/dev/null 2>&1 || true
  "$LAUNCHCTL" bootout "system/$LABEL" >/dev/null 2>&1 || true
  rollback_ok=true
  for index in "${!AUXILIARY_FILES[@]}"; do
    module="${AUXILIARY_FILES[$index]}"
    restore_file "$RUNTIME_DIR/$module" "$BACKUP_DIR/$module" "${PRIOR_AUXILIARY_MODES[$index]}" \
      || rollback_ok=false
  done
  if [[ -n "$STAGED_CODING_PROFILE" ]]; then
    restore_file "$CODING_LAUNCHER_PROFILE" "$BACKUP_DIR/coding-launcher.json" "$prior_coding_profile_mode" \
      && cmp -s "$CODING_LAUNCHER_PROFILE" "$BACKUP_DIR/coding-launcher.json" \
      && cmp -s "$CODING_LAUNCHER" "$BACKUP_DIR/coding-poteto.cjs" \
      || rollback_ok=false
  fi
  restore_file "$WORKER_SCRIPT" "$BACKUP_DIR/worker" "$prior_worker_mode" \
    || rollback_ok=false
  restore_file "$PROFILE_REGISTRY_SCRIPT" "$BACKUP_DIR/fleet-node-profiles" "$prior_profile_registry_mode" \
    || rollback_ok=false
  restore_file "$LOCAL_RESOURCE_ADMISSION_SCRIPT" "$BACKUP_DIR/local-resource-admission" "$prior_local_resource_admission_mode" \
    || rollback_ok=false
  restore_file "$SCRIPT_RUNNER_SCRIPT" "$BACKUP_DIR/script-runner" "$prior_script_runner_mode" \
    || rollback_ok=false
  restore_file "$SCRIPT_DOCKER_SCRIPT" "$BACKUP_DIR/script-docker" "$prior_script_docker_mode" \
    || rollback_ok=false
  restore_file "$RESOURCE_POLICY_SCRIPT" "$BACKUP_DIR/resource-policy" "$prior_resource_policy_mode" \
    || rollback_ok=false
  restore_file "$CONTAINER_IDENTITY_SCRIPT" "$BACKUP_DIR/container-identity" "$prior_container_identity_mode" \
    || rollback_ok=false
  restore_file "$RUNTIME_DIR/node-probe.cjs" "$BACKUP_DIR/probe" "$prior_probe_mode" \
    || rollback_ok=false
  restore_file \
    "$WORKSPACE_MANAGER_SCRIPT" \
    "$BACKUP_DIR/workspace-manager" \
    "$prior_workspace_manager_mode" \
    || rollback_ok=false
  restore_file \
    "$ATTEMPT_RUNNER_SCRIPT" \
    "$BACKUP_DIR/attempt-runner" \
    "$prior_attempt_runner_mode" \
    || rollback_ok=false
  restore_file \
    "$ORCHESTRATOR_RUNNER_SCRIPT" \
    "$BACKUP_DIR/orchestrator-runner" \
    "$prior_orchestrator_runner_mode" \
    || rollback_ok=false
  restore_file \
    "$ATTEMPT_RESOURCES_SCRIPT" \
    "$BACKUP_DIR/attempt-resources" \
    "$prior_attempt_resources_mode" \
    || rollback_ok=false
  restore_file \
    "$CREDENTIAL_ENVELOPE_SCRIPT" \
    "$BACKUP_DIR/credential-envelope" \
    "$prior_credential_envelope_mode" \
    || rollback_ok=false
  restore_file \
    "$GITHUB_CREDENTIAL_ENVELOPE_SCRIPT" \
    "$BACKUP_DIR/github-credential-envelope" \
    "$prior_github_credential_envelope_mode" \
    || rollback_ok=false
  restore_file "$installed_plist" "$BACKUP_DIR/plist" "$prior_plist_mode" \
    || rollback_ok=false
  restore_file \
    "$ACCESS_HELPER" \
    "$BACKUP_DIR/access-helper" \
    "$prior_access_helper_mode" \
    || rollback_ok=false
  restore_file \
    "$installed_access_plist" \
    "$BACKUP_DIR/access-plist" \
    "$prior_access_plist_mode" \
    || rollback_ok=false
  if [[ "$rollback_ok" == true && "$prior_access_service_loaded" == true ]]; then
    "$LAUNCHCTL" bootstrap system "$installed_access_plist" >/dev/null 2>&1 \
      || rollback_ok=false
    "$LAUNCHCTL" kickstart -k "system/$ACCESS_LABEL" >/dev/null 2>&1 \
      || rollback_ok=false
  fi
  if [[ "$rollback_ok" == true && "$prior_service_loaded" == true ]]; then
    "$LAUNCHCTL" bootstrap system "$installed_plist" >/dev/null 2>&1 \
      || rollback_ok=false
    "$LAUNCHCTL" kickstart -k "system/$LABEL" >/dev/null 2>&1 \
      || rollback_ok=false
  fi
  if [[ "$rollback_ok" == true ]]; then
    die "install_failed_rolled_back"
  fi
  die "install_failed_rollback_incomplete"
fi

INSTALL_SUCCEEDED=true
echo "installed: system/$LABEL for $machine_id"
