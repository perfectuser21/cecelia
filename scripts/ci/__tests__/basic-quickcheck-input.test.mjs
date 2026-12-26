import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync, appendFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fixedInputFixture} from './fixtures/verification-input-git.mjs';
import {collectVerificationInputEvidence, verifyVerificationInputEvidence} from '../implementation-verification-inputs.mjs';

const current = '28ba9c894866bb2598300ce044e2caf04d3d0aa8';
const historical = 'b910dd6b556526fdf1a55c69c11b756c36df58bf';
const quick = 'scripts/quickcheck.sh';
const integrity = 'packages/engine/scripts/e2e-integrity-check.sh';
const reader = 'scripts/dev/__tests__/quickcheck-dod-guard.test.ts';
const oldReader = 'packages/engine/tests/devgate/quickcheck-dod-guard.test.ts';
const config = 'scripts/dev/vitest.config.mjs';

function replay(t, revision, changes) {
  const {root, git, source} = fixedInputFixture(t);
  const files = revision === current
    ? [config, 'scripts/dev/check.mjs', reader]
    : ['scripts/ci/basic-scope.mjs', 'scripts/ci/skill-source-tests.mjs', 'packages/engine/vitest.config.ts', oldReader, integrity];
  for (const path of ['.github/workflows/ci.yml', 'scripts/ci/run-basic-check.mjs', quick, ...files]) {
    mkdirSync(dirname(join(root, path)), {recursive: true});
    writeFileSync(join(root, path), execFileSync('git', ['show', revision + ':' + path]));
  }
  function commit() {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: 工具输入');
    return git('rev-parse', 'HEAD');
  }
  source.base_revision = commit();
  source.changed_files = Object.keys(changes).map(path => ({path}));
  for (const [path, content] of Object.entries(changes)) {
    mkdirSync(dirname(join(root, path)), {recursive: true});
    if (content === null) appendFileSync(join(root, path), '\n');
    else writeFileSync(join(root, path), content);
  }
  source.head_revision = commit();
  const evidence = collectVerificationInputEvidence(root, {source});
  assert.equal(evidence.execution_status, 'not_evaluated');
  assert.equal(evidence.native_owner_authorized, false);
  return {root, source, evidence};
}

test('现行 scripts 测试复制 QuickCheck，只证明输入选择，旧工具同名文件没有资格', t => {
  const {root, source, evidence} = replay(t, current, {[quick]: null, [integrity]: 'echo retired'});
  assert.deepEqual(evidence.rows.map(row => row.input_facts.source.side), ['base', 'head']);
  for (const row of evidence.rows) {
    assert.equal(row.input_facts.path, quick);
    assert.equal(row.witness.reader.path, reader);
    assert.equal(row.witness.reader.source.revision, row.input_facts.source.revision);
    assert.equal(row.execution_status, 'not_evaluated');
    assert.equal(row.coverage, 'unknown');
  }
  assert.ok(evidence.unproven.some(item => item.path === integrity && item.side === 'head'));
  evidence.rows[0].witness.reader.path = oldReader;
  assert.throws(() => verifyVerificationInputEvidence(root, {source, evidence}), /WITNESS_MISMATCH/);
});

for (const [path, content] of [
  [reader, "it.skip('scripts/quickcheck.sh', () => {})"],
  [config, "export default {test:{include:['other/*.test.ts']}}"],
  ['scripts/dev/check.mjs', 'process.exit(0)'],
  ['.github/workflows/ci.yml', 'jobs: {}'],
]) {
  test('候选缺少选择证据时保留基线，拒绝借用 ' + path, t => {
    const {evidence} = replay(t, current, {[quick]: null, [path]: content});
    assert.deepEqual(evidence.rows.map(row => row.input_facts.source.side), ['base']);
    assert.ok(evidence.unproven.some(item => item.path === quick && item.side === 'head'));
  });
}

test('退役前的固定工作流、配置与测试共同证明旧工具输入', t => {
  const {evidence} = replay(t, historical, {[quick]: null, [integrity]: null});
  assert.deepEqual(evidence.rows.map(row => row.input_facts.path), [quick, integrity, quick, integrity]);
  for (const row of evidence.rows) {
    assert.equal(row.witness.reader.path, oldReader);
    assert.equal(row.witness.kind, row.input_facts.path === quick ? 'selected_fixture_copy_input' : 'selected_fixture_read_input');
  }
});
