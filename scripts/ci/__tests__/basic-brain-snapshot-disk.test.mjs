import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const identity = {
  request_id: '01234567-89ab-4cde-8012-3456789abcde',
  sha: 'a'.repeat(40),
  container_id: 'b'.repeat(64),
  image_id: 'sha256:' + 'c'.repeat(64),
  daemon_id: '12345678-1234-4321-89ab-123456789abc',
  filesystem_id: 'ff1234567890abcd',
};

const restore = `
set -euo pipefail
source scripts/lib/brain-staging.sh
db=cecelia-admission-db
image=$image_id
docker() {
  case "$*" in
    "exec cecelia-node-brain node "*) printf %s "$bytes"; return ;;
    "exec cecelia-node-brain sh "*) echo dump; return ;;
    "--host $BRAIN_CANDIDATE_DOCKER_HOST "*) shift 2 ;;
    *) [[ -z "$BRAIN_CANDIDATE_DOCKER_HOST" ]] || return 1 ;;
  esac
  if [[ $1 == inspect ]]; then echo inspect >> "$scratch/calls"; fi
  case "$*" in
    "inspect $db --format {{.Id}} "*staging.request*)
      local id=$container_id label=admission-v1 request=$request_id
      if [[ -f "$scratch/measured" ]]; then
        case "$fault" in
          container) id=9\${id:1} ;;
          label) label=other ;;
          request) request=other ;;
          duplicate-identity) echo PRIVATE ;;
        esac
      fi
      printf '%s "%s" "%s"\n' "$id" "$label" "$request"
      [[ $fault != failed-label ]]; return ;;
    "inspect $db --format {{.Id}}") value=$container_id; key=container ;;
    "inspect $db --format "*staging.request*) value=$request_id; key=request ;;
    "inspect $db --format "*staging*) value=admission-v1; key=label ;;
    "info --format {{.ID}}") value=$daemon_id; key=daemon ;;
    "exec $container_id stat -f -c %i /var/lib/postgresql/data") value=$filesystem_id; key=filesystem ;;
    "exec $container_id df -Pk /var/lib/postgresql/data")
      echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
      value="/dev/vda 9000000 3757119 $kib 42% $mount"
      if [[ $kib == 0 ]]; then value="/dev/vda 9000000 9000000 0 100% $mount"; fi
      if [[ $fault == duplicate ]]; then echo "$value"; fi
      touch "$scratch/measured"; key=df ;;
    "exec -i $container_id pg_restore "*) cat; return ;;
    *) return 1 ;;
  esac
  if [[ $fault == "$key" && -f "$scratch/measured" ]]; then value=9\${value:1}; fi
  if [[ $fault == "before-$key" && ! -f "$scratch/measured" ]]; then value=PRIVATE; fi
  echo "$value"
  if [[ $fault == "failed-$key" ]]; then echo PRIVATE >&2; return 1; fi
}
trap 'echo "result=\${snapshot_failure:-unknown}"' EXIT
stage_snapshot_restore
`;

function run(t, overrides = {}, status = 1) {
  const scratch = mkdtempSync(join(tmpdir(), 'snapshot-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const result = spawnSync('bash', ['-c', restore], {
    encoding: 'utf8', cwd: new URL('../../../', import.meta.url),
    env: { PATH: process.env.PATH, BRAIN_CANDIDATE_DOCKER_HOST: 'ssh://user@mac',
      ...identity, scratch, bytes: '512', kib: '5242881', mount: '/var/lib/postgresql/data', fault: '', ...overrides },
  });
  const log = result.stdout + result.stderr;
  assert.equal(result.status, status, log);
  assert.doesNotMatch(log, /PRIVATE/);
  if (status) assert.doesNotMatch(log, /dump/);
  if (!status) assert.equal(readFileSync(join(scratch, 'calls'), 'utf8').trim().split('\n').length, 3);
  return log;
}

test('快照预算等值时仍差一字节，原日志仅一条完整记录', t => {
  const log = run(t);
  const lines = log.split('\n').filter(line => line.includes('[staging-disk]'));
  assert.equal(lines.length, 1, log);
  assert.match(lines[0], /^\[staging-disk\] \{\S+\}$/);
  assert.deepEqual(JSON.parse(lines[0].slice('[staging-disk] '.length)), {
    ...identity, database_bytes: '512', available_bytes: '5368710144',
    required_bytes: '5368710145', shortfall_bytes: '1',
  });
});

test('可用空间为零时保留完整字节差额', t => {
  const log = run(t, { bytes: '10000000000', kib: '0' });
  const line = log.split('\n').find(row => row.startsWith('[staging-disk] '));
  assert.ok(line, log);
  assert.deepEqual(JSON.parse(line.slice('[staging-disk] '.length)), {
    ...identity, database_bytes: '10000000000', available_bytes: '0',
    required_bytes: '25368709121', shortfall_bytes: '25368709121',
  });
});

test('容量充足沿用原日志并恢复', t => {
  const log = run(t, { bytes: '508' }, 0);
  assert.match(log, /database_bytes=508 available_kib=5242881 reserve_bytes=5368710136/);
  assert.match(log, /dump/);
  assert.doesNotMatch(log, /staging-disk/);
});

test('缺证、错挂载、身份漂移、测量失败和非法容量均不发记录', t => {
  for (const input of [
    { bytes: '0512' }, { bytes: '9007199254740991' }, { kib: 'PRIVATE' }, { fault: 'duplicate' },
    { mount: '/' }, { filesystem_id: '0000' }, { daemon_id: 'PRIVATE' }, { request_id: '-'.repeat(36) },
    { sha: 'A'.repeat(40) }, { image_id: 'PRIVATE' },
    ...['container', 'label', 'request', 'duplicate-identity', 'daemon', 'filesystem', 'before-daemon', 'before-filesystem',
      'failed-df', 'failed-filesystem', 'failed-daemon', 'failed-label'].map(fault => ({ fault })),
  ]) assert.doesNotMatch(run(t, input), /staging-disk/, JSON.stringify(input));
});

test('快照容量不足只在已知 Mac 上归因 Mac，其他候选保留资源类型', t => {
  for (const host of ['', 'ssh://user@mac', 'ssh://administrator@100.71.151.105']) {
    const log = run(t, {BRAIN_CANDIDATE_DOCKER_HOST:host});
    assert.match(log, host.endsWith('100.71.151.105') ? /result=mac_capacity/ : /result=candidate_capacity/);
  }
});
