import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const body = `set -euo pipefail
source scripts/lib/brain-snapshot.sh
db=cecelia-admission-db
request_id=synthetic
sha=synthetic
docker() {
  shift 2
  if [[ $1 == node ]]; then echo 512; else "$@"; fi
}
candidate_docker() {
  case "$1:$2" in
    inspect:*) case "$4" in
      *Id*request*) printf '%064d "admission-v1" "%s"' 1 "$request_id" ;;
      *Id*) printf '%064d' 1 ;;
      *request*) echo "$request_id" ;;
      *) echo admission-v1 ;;
    esac ;;
    exec:-i) shift 3; "$@" ;;
    exec:*) shift 2
      if [[ $1 == df ]]; then
        printf 'header\\nfixture 9000000 1 8000000 1%% /data\\n'
      else "$@"; fi ;;
    *) return 1 ;;
  esac
}
stage_snapshot_restore
`;

test('仅实测版本且双端支持时导出一次 zstd，其他情况保留 gzip', t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tool = (name, script) => writeFileSync(join(dir, name), '#!/bin/sh\n' + script, { mode: 0o755 });
  tool('pg_restore', `if test "$1" = --version; then echo "pg_restore (PostgreSQL) $receiver"; else echo "$@"; cat; fi`);
  tool('pg_config', `if test "$1" = --version; then echo "PostgreSQL $config"; else echo "$flags"; fi`);
  const version = '17.12 (Debian)';
  for (const [overrides, expected] of [
    [{}, 'zstd'], [{ symbol: '' }, 'gzip'], [{ producer: '18.0' }, 'gzip'],
    [{ receiver: '17.13 (Debian)' }, 'gzip'], [{ config: '17.11' }, 'gzip'],
    [{ flags: '--with-zstd=no' }, 'gzip'],
  ]) {
    const env = { PATH: dir + ':' + process.env.PATH, DB_NAME: 'cecelia', receiver: version,
      config: version, flags: "'--with-zstd'", producer: '19.0', symbol: 'ZSTD_compressStream2', ...overrides };
    tool('pg_dump', `if test "$1" = --version; then echo "pg_dump (PostgreSQL) $producer"; exit; fi
      : "${env.symbol}"
      echo "$@"`);
    const result = spawnSync('bash', ['-c', body], { env, encoding: 'utf8', cwd: new URL('../../../', import.meta.url) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.match(/--transaction-size=\d+/g), ['--transaction-size=250']);
    assert.match(result.stdout, /--exit-on-error/);
    assert.deepEqual(result.stdout.match(/--compress=\S+/g), [`--compress=${expected}:1`], JSON.stringify(overrides));
  }
});
