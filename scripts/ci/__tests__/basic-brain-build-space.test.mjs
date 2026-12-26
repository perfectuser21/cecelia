import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { candidateFixture } from './helpers/brain-candidate-runtime.fixture.mjs';

function attempt(t, history, before = '42896704', after = '41041080', age = 0) {
  const f = candidateFixture(t);
  Object.assign(f.env, {
    ENV_REGION: 'us', CECELIA_IMAGE_DEPLOYMENT_ID: randomUUID(),
    DB_BYTES: '18445096627', DB_AFTER: '18450683571', MAC_BEFORE: before, MAC_AFTER: after,
  });
  if (history) {
    const timestamp = new Date(Date.now() - age).toISOString().replace(/[:.]/g, '-');
    writeFileSync(join(f.repo, 'logs', 'cecelia-deploy-' + timestamp + '.log'), history);
  }
  const initial = f.state('local');
  const result = f.run('bash scripts/brain-build.sh');
  const commands = f.commands();
  if (result.status !== 0) {
    assert.deepEqual(f.state('local'), initial);
    assert.ok(!commands.some(a => a.includes('save') || a.includes('load') || a[0] === 'tag'));
  }
  return { ...result, builds: commands.filter(a => a.includes('build')).length };
}

test('验收盘按近期实际构建占用提前拒绝重复构建，余量恢复后仍复测', t => {
  const first = attempt(t);
  assert.equal(first.status, 1);
  assert.equal(first.builds, 1);
  assert.match(first.stderr, /phase=us_import .*"shortfall_bytes":"244010343"/);
  const retry = attempt(t, first.stderr);
  assert.equal(retry.status, 1);
  assert.equal(retry.builds, 0, '同盘已有构建占用证据，仍重复构建');
  assert.match(retry.stderr, /phase=build .*"required_bytes":"44159061351".*"shortfall_bytes":"232836455"/);
  assert.match(retry.stderr, / build mac_capacity /);
  assert.match(retry.stderr, /"build_bytes":"1900158976","source":"cecelia-deploy-/);
  const larger = attempt(t, first.stderr.replace('available_kib=42896704', 'available_kib=42896705'));
  assert.equal(larger.builds, 0);
  assert.match(larger.stderr, /"shortfall_bytes":"232837479"/);
  const drift = attempt(t, first.stderr, '43124084');
  assert.equal(drift.builds, 1);
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /phase=us_import .*"shortfall_bytes":"244010343"/);
  const recovered = attempt(t, first.stderr, '43124084', '41280000');
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.builds, 1);
});

test('残缺、跨盘、身份冲突或过期的历史不阻塞当前可行构建', t => {
  const { stderr } = attempt(t);
  for (const [history, age] of [
    [stderr.split('phase=us_import')[0]],
    [stderr.replace('candidate-daemon', 'other-daemon')],
    [stderr.replace('filesystem=abcd', 'filesystem=beef')],
    [stderr.replace('build passed sha256:b', 'build passed sha256:a')],
    [stderr, 86400000],
  ]) {
    const result = attempt(t, history, '42896704', '41280000', age);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.builds, 1);
  }
});
