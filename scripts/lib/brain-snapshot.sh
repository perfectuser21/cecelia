#!/usr/bin/env bash
# 完整快照只走管道；导出、传输与恢复重叠，合并计时。
stage_clock_ms() { node -e 'process.stdout.write(String(process.hrtime.bigint()/1000000n))'; }
stage_timing_begin() { timing_phase="$1"; timing_started=$(stage_clock_ms); }
stage_timing_end() {
    [[ -n "${timing_phase:-}" ]] || return 0
    local ended duration
    ended=$(stage_clock_ms); duration=$((ended-timing_started))
    [[ "$duration" -ge 0 ]] || return 1
    timing_entries="${timing_entries:-}${timing_phase}:${duration},"
    echo "[staging-timing] request=$request_id sha=$sha phase=$timing_phase duration_ms=$duration"
    timing_phase=''
}
stage_snapshot_identity() {
    local value
    value=$(candidate_docker inspect "$db" --format '{{.Id}}') || return 1
    [[ "$value" == "$snapshot_container" ]] || return 1
    value=$(candidate_docker inspect "$db" --format '{{index .Config.Labels "cecelia.staging"}}') || return 1
    [[ "$value" == admission-v1 ]] || return 1
    value=$(candidate_docker inspect "$db" --format '{{index .Config.Labels "cecelia.staging.request"}}') || return 1
    [[ "$value" == "$request_id" ]]
}
stage_snapshot_disk_identity() {
    local daemon filesystem uuid='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    [[ "$db" == cecelia-admission-db && "$request_id" =~ $uuid ]] || return 1
    [[ "${sha:-}" =~ ^[a-f0-9]{40}$ && "${image:-}" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    daemon=$(candidate_docker info --format '{{.ID}}') || return 1
    [[ "$daemon" =~ $uuid ]] || return 1
    filesystem=$(candidate_docker exec "$snapshot_container" stat -f -c %i /var/lib/postgresql/data) || return 1
    [[ "$filesystem" =~ ^[0-9a-f]+$ && "$filesystem" =~ [1-9a-f] ]] || return 1
    printf '%s:%s' "$daemon" "$filesystem"
}
stage_snapshot_budget() {
    stage_snapshot_measure "$1" "$2"
}
stage_snapshot_measure() {
    node --input-type=module - "$@" <<'NODE'
import { pathToFileURL } from 'node:url';
const [database_bytes, input, ...context] = process.argv.slice(2);
const probe = context.length === 3;
const [request_id, sha, container_id, image_id] = probe ? [] : context;
const identity = context.at(-1);
const max = BigInt(Number.MAX_SAFE_INTEGER);
const valid = x => /^(0|[1-9][0-9]*)$/.test(x) && BigInt(x) <= max;
const fromDf = context.length > 0;
let kib = input, dataMount = false;
if (fromDf) {
    const [header, ...rows] = input.split('\n');
    if (rows.length !== 1) process.exit(1);
    const fields = rows[0].trim().split(/\s+/);
    const [, total, used, free, percent, mount] = fields;
    if (fields.length !== 6 || ![total, used, free].every(valid) || total === '0' ||
        BigInt(used) + BigInt(free) > BigInt(total) || !/^(100|[1-9]?\d)%$/.test(percent)) process.exit(1);
    kib = free;
    dataMount = mount === '/var/lib/postgresql/data' &&
        header.trim().replace(/\s+/g, ' ') === 'Filesystem 1024-blocks Used Available Capacity Mounted on';
}
if (probe && !dataMount) process.exit(1);
if (![database_bytes, kib].every(valid)) process.exit(1);
const snapshotReserve = bytes => 2n * bytes + 5368709120n;
const reserve = snapshotReserve(BigInt(database_bytes)), available = 1024n * BigInt(kib);
if (reserve > max || available > max) process.exit(1);
let forecast;
if (probe && context[0] === 'build' && available > reserve) {
    const root = context[1];
    const { recentBuildSpace } = await import(pathToFileURL(root + '/scripts/lib/brain-build-space.mjs'));
    forecast = recentBuildSpace(root + '/logs', identity, snapshotReserve);
}
const required = reserve + (forecast?.bytes ?? 0n) + 1n;
if (available >= required) {
    process.stdout.write(fromDf ? `${kib} ${reserve}` : String(reserve));
} else {
    if (!identity || !dataMount) process.exit(1);
    const [daemon_id, filesystem_id] = identity.split(':');
    process.stdout.write(JSON.stringify({
        request_id, sha, container_id, image_id, daemon_id, filesystem_id, database_bytes,
        available_bytes: String(available), required_bytes: String(required),
        shortfall_bytes: String(required - available),
        build_bytes: forecast?.bytes.toString(), source: forecast?.source,
    }));
    process.exitCode = 2;
}
NODE
}
stage_database_bytes() {
    docker exec cecelia-node-brain node --input-type=module -e '
      const {default:pg}=await import("pg");const {DB_DEFAULTS}=await import("./src/db-config.js");
      const c=new pg.Client(DB_DEFAULTS);await c.connect();
      try { const r=await c.query("SELECT pg_database_size(current_database())::text AS bytes");process.stdout.write(r.rows[0].bytes); }finally{await c.end();}
    ' 2>/dev/null
}

stage_capacity_reason() {
    if [[ "${BRAIN_CANDIDATE_DOCKER_CONTEXT:-}" == mac-studio ||
        ( -z "${BRAIN_CANDIDATE_DOCKER_CONTEXT:-}" && "${BRAIN_CANDIDATE_DOCKER_HOST:-}" == ssh://administrator@100.71.151.105 ) ]]; then
        echo mac_capacity
    else
        echo candidate_capacity
    fi
}

stage_capacity_probe() {
    local daemon production estimated sample filesystem budget after
    daemon=$(candidate_docker info --format '{{.ID}}') || return 1
    production=$(docker info --format '{{.ID}}') || return 1
    [[ -n "$daemon" && -n "$production" && "$daemon" != "$production" ]] || return 1
    estimated=$(stage_database_bytes) || return 1
    sample=$(candidate_docker run --rm --read-only --network none --entrypoint sh pgvector/pgvector:pg17 -ec '
        export LC_ALL=C
        dir=/var/lib/postgresql/data
        stat -f -c %i "$dir"
        df -Pk "$dir"
        stat -f -c %i "$dir"
    ') || return 1
    filesystem=${sample%%$'\n'*}
    [[ "$filesystem" =~ ^[0-9a-f]+$ && "$filesystem" =~ [1-9a-f] && "$filesystem" == "${sample##*$'\n'}" ]] || return 1
    [[ -z "${2:-}" || "$daemon:$filesystem" == "$2" ]] || return 1
    after=$(candidate_docker info --format '{{.ID}}') || return 1
    [[ "$daemon" == "$after" ]] || return 1
    sample=${sample#*$'\n'}
    sample=${sample%$'\n'*}
    if budget=$(stage_snapshot_measure "$estimated" "$sample" "$1" "$ROOT_DIR" "$daemon:$filesystem"); then
        printf '[staging-probe] phase=%s filesystem=%s available_kib=%s reserve_bytes=%s\n' "$1" "$filesystem" "${budget% *}" "${budget#* }" >&2
        printf '%s:%s' "$daemon" "$filesystem"
    else
        if [[ $? == 2 && "$budget" == '{'*'}' ]]; then
            printf '[staging-probe] phase=%s %s\n' "$1" "$budget" >&2
            release_stage "$BUILD_SHA" "$1" "$(stage_capacity_reason)" "${CANDIDATE_ID:-}"
        fi
        return 1
    fi
}

stage_snapshot_restore() {
    local estimated available reserve before after sample budget
    phase=disk-budget
    snapshot_container=$(candidate_docker inspect "$db" --format '{{.Id}}' 2>/dev/null) || return 1
    [[ "$snapshot_container" =~ ^[a-f0-9]{64}$ ]] || return 1
    stage_snapshot_identity 2>/dev/null || return 1
    estimated=$(stage_database_bytes) || return 1
    before=$(stage_snapshot_disk_identity 2>/dev/null) || before=''
    sample=$(candidate_docker exec "$snapshot_container" df -Pk /var/lib/postgresql/data 2>/dev/null) || return 1
    if budget=$(stage_snapshot_measure "$estimated" "$sample" "$request_id" "${sha:-}" "$snapshot_container" "${image:-}" "$before" 2>/dev/null); then
        [[ "$budget" =~ ^[0-9]+[[:blank:]][0-9]+$ ]] || return 1
        read -r available reserve <<< "$budget"
    else
        if [[ $? == 2 && "$budget" == '{"request_id":'*'}' ]] && after=$(stage_snapshot_disk_identity 2>/dev/null) &&
            [[ "$after" == "$before" ]] && stage_snapshot_identity 2>/dev/null; then
            snapshot_failure=$(stage_capacity_reason)
            printf '[staging-disk] %s\n' "$budget" >&2
        fi
        echo 'Docker盘不足以安全恢复候选快照或容量非法' >&2
        return 1
    fi
    echo "[staging] request=$request_id sha=$sha database_bytes=$estimated available_kib=$available reserve_bytes=$reserve"
    if [[ "${ENV_REGION:-}" == us ]]; then
        brain_us_disk_budget || { snapshot_failure=us_capacity; echo '美国数据盘余量不足或未知，禁止快照导出' >&2; return 1; }
    fi
    phase=snapshot-restore
    stage_timing_begin export_transfer_restore
    local compression=gzip:1
    if candidate_docker exec "$snapshot_container" sh -ec '
        version=$(pg_restore --version)
        case "$version" in "pg_restore (PostgreSQL) 17.12 "*) ;; *) exit 1 ;; esac
        config=$(pg_config --version)
        test "$config" = "PostgreSQL ${version#*PostgreSQL) }"
        flags=$(pg_config --configure)
        printf "%s\n" "$flags" | tr -d "\047" | grep -Eq "(^| )--with-zstd( |$)"
    ' </dev/null >/dev/null 2>&1; then
        compression=zstd:1
    fi
    stage_snapshot_identity || return 1
    # 保留一次完整快照与外键；pipefail同时传播producer、传输及restore错误。
    docker exec cecelia-node-brain sh -ec '
      test "$DB_NAME" = cecelia
      compression=gzip:1
      if test "$1" = zstd:1 &&
         version=$(pg_dump --version) &&
         test "$version" = "pg_dump (PostgreSQL) 19.0" &&
         LC_ALL=C grep -aq ZSTD_compressStream2 "$(command -v pg_dump)" 2>/dev/null; then
          compression=zstd:1
      fi
      export PGPASSWORD="$DB_PASSWORD"
      exec pg_dump -h "$DB_HOST" -p "${DB_PORT:-5432}" -U "$DB_USER" -d "$DB_NAME" -Fc --no-owner --no-acl --compress="$compression"
    ' sh "$compression" | candidate_docker exec -i "$snapshot_container" pg_restore -h 127.0.0.1 --exit-on-error --no-owner --no-acl -U cecelia -d cecelia_staging || return $?
    stage_snapshot_identity || return 1
    stage_timing_end
}
