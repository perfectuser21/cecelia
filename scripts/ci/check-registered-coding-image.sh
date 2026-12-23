#!/usr/bin/env bash
# 检查部署实际使用的镜像。负例只修改本次隔离容器的可写层。
set -euo pipefail
docker run --rm -i --network none --entrypoint node "${1:?需要 Brain 镜像}" --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { renameSync } from 'node:fs';

const checks = spawnSync('gh', ['pr', 'checks', '--required', '--json', 'name,bucket', '--help'], {
  encoding: 'utf8',
  env: { ...process.env, GOGC: 'off' },
});
assert.equal(checks.status, 0, checks.error?.message || checks.stderr);
console.log('镜像内 gh 可解析必需检查的 JSON 参数');

const cli = '/app/scripts/register-coding-product.mjs';
const grants = '/app/scripts/registered-coding/grants.mjs';
const worker = '/app/scripts/registered-coding/worker.mjs';
const help = () => spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });

assert.equal(typeof (await import(grants)).applyRegisteredGrants, 'function');
assert.equal(typeof (await import(worker)).prepareRegisteredWorker, 'function');
const result = help();
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /worker --dry-run/);
assert.match(result.stdout, /grants --dry-run/);
console.log('已从运行镜像加载 Worker 和 grants，登记 CLI 帮助可用');

for (const file of [cli, grants, worker]) {
  renameSync(file, file + '.unavailable');
  try {
    const broken = help();
    assert.notEqual(broken.status, 0);
    assert.ok(broken.stderr.includes('Cannot find module') && broken.stderr.includes(file), broken.stderr);
    console.log('确认缺少该文件时登记命令失败', file);
  } finally {
    renameSync(file + '.unavailable', file);
  }
}
NODE
