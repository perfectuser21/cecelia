import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveAuthoringAssembly } from '../../../packages/brain/src/workflow-authoring/assembly-resolver.js';

const directory = new URL('../../../packages/brain/scripts/commander-workflow/operations/hk-backup/', import.meta.url);
const authoringTask = 'c23b7968-4538-4a04-afde-0c143d8aa61c';
const artifactRevision = 'a'.repeat(40);
const definitionRevision = 'b'.repeat(40);

test('备份专用定义由正式组装读取入口解析为独立代码活动', async () => {
  const entry = new URL('definition.mjs', directory);
  const definition = existsSync(entry)
    ? (await import(entry)).composeBackupDefinition({ artifactRevision, definitionRevision }).output.definition
    : undefined;
  const client = {
    async query(sql, args) {
      if (sql === 'SELECT id,payload,result FROM tasks WHERE id=$1') {
        assert.deepEqual(args, [authoringTask]);
        return { rows: [{
          id: authoringTask, payload: { workflow_authoring: true },
          result: { workflow_authoring: { outputs: { compose: { definition } } } },
        }] };
      }
      assert.match(sql, /^(BEGIN READ ONLY|COMMIT|ROLLBACK)$/);
      return { rows: [] };
    },
    release() {},
  };
  const result = await resolveAuthoringAssembly({ connect: async () => client }, authoringTask)
    .catch(error => ({ status: error.status, message: error.message }));
  assert.equal(result.status ?? 200, 200, result.message);
  assert.equal(result.plan.structurally_complete, true, JSON.stringify(result.plan.gaps));
  assert.equal(result.plan.callable, false);
  assert.equal(result.plan.activities[0].implementation.path, 'packages/brain/scripts/commander-workflow/operations/hk-backup/adapter.mjs');
});

const compose = async () => {
  const { composeBackupDefinition } = await import(new URL('definition.mjs', directory));
  return composeBackupDefinition({ artifactRevision, definitionRevision });
};
const local = file => readFile(new URL(path.basename(file), directory));
const source = {
  repository: 'perfectuser21/zenithjoy-toonflow',
  revision: 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8',
  tree: 'd8c1c71fb5b94ec228b13dea92426d0973c149b2',
  path: 'deploy/delivery/backupVolume.py',
  blob: '0bf0292ccd86e18c8b24f74b0a3d3212a887d470',
  sha256: '47e48666336713f8123269c43197d9dcd8c10263acb3387ecc0c50c3144f4390',
};
const validationInput = () => ({
  volume_bytes: 27648851968,
  fixture_profile: 'canvas-hk-expanded-backup-25_75gib',
  min_nonzero_mib_blocks: 3878,
  compare_timeout_seconds: 60,
  independent_thaw_seconds: 300,
});

test('现有 compose 事务保留原认领并读回同一份定义及摘要', async () => {
  const { definitionDigest } = await import('../../../packages/brain/src/workflow-authoring/contracts.js');
  const { validateDefinition, validateReferences } = await import('../../../packages/brain/src/workflow-authoring/registration.js');
  const { submitAuthoring } = await import('../../../packages/brain/src/workflow-authoring/store.js');
  const body = await compose();
  const capabilityId = body.output.definition.capability_id;
  const row = { id: authoringTask, status: 'in_progress', claimed_by: 'fixture-owner',
    payload: { workflow_authoring: true },
    result: { workflow_authoring: { stage: 'compose', revision: 2,
      request: { actor: 'fixture-owner' }, outputs: { intake: { capability_id: capabilityId } }, receipts: [] } } };
  const client = {
    async query(sql, args) {
      if (sql.startsWith('SELECT id, tenant_id') || sql === 'SELECT id,payload,result FROM tasks WHERE id=$1') {
        assert.deepEqual(args, [authoringTask]);
        return { rows: [structuredClone(row)] };
      }
      if (sql.includes('FROM capabilities')) {
        assert.deepEqual(args, [capabilityId]);
        return { rows: [{ id: capabilityId, parent_journey_id: randomUUID(), status: 'active' }] };
      }
      if (sql.includes('FROM skill_registry')) assert.deepEqual(args, [[]]);
      else if (sql.startsWith('UPDATE tasks')) {
        assert.equal(args[0], authoringTask);
        row.result.workflow_authoring = JSON.parse(args[1]);
      } else assert.match(sql, /^(BEGIN( READ ONLY)?|COMMIT|ROLLBACK)$/);
      return { rows: [] };
    },
    release() {},
  };
  const pool = { connect: async () => client };
  const { state, receipt } = await submitAuthoring(pool, authoringTask, body, { validateDefinition, validateReferences });
  assert.equal(state.stage, 'build');
  assert.equal(state.revision, 3);
  assert.equal(receipt.actor, 'fixture-owner');
  assert.equal(row.claimed_by, 'fixture-owner');
  const { plan } = await resolveAuthoringAssembly(pool, authoringTask);
  assert.equal(plan.definition_sha256, definitionDigest(body.output.definition));
  assert.equal(plan.structurally_complete, true);
});

test('冻结回执绑定真实 Definition、profile 和依赖字节，Foundation Worker 能装载，候选执行仍按原门禁拒绝', async t => {
  const { commandsFor } = await import('../run-basic-check.mjs');
  assert.ok(commandsFor('scripts').some(step => step.command === 'node'
    && step.args.includes('scripts/ci/__tests__/basic-hk-backup-foundation.test.mjs')));
  const { validateRequest, validateSubmission } = await import('../../../packages/brain/src/workflow-authoring/contracts.js');
  const { validateDefinition } = await import('../../../packages/brain/src/workflow-authoring/registration.js');
  const { prepareDefinitionFreeze, assertPreparedFreeze } = await import('../../../packages/brain/src/workflow-authoring/freeze.js');
  const { validateFoundationInput, parseFoundationProfile, preparedFoundationRun } =
    await import('../../../packages/brain/src/workflow-foundation/contracts.js');
  const { compileInvocation } = await import('../../../packages/brain/src/orchestrator/invocation-plan.js');
  const { prepareFoundationJob } = await import('../../../packages/brain/scripts/commander-workflow/foundation-worker-bundle.mjs');
  const { backupDefinitionDocument } = await import(new URL('definition.mjs', directory));
  const input = validationInput();
  validateRequest({ operation: 'create', goal: '隔离验证', actor: 'test',
    execution_protocol: 'workflow-authoring-execution-v1', registration_protocol: 'definition-freeze-v1',
    assembly_mode: true, validation_input: input });
  const body = validateSubmission(await compose());
  const definition = body.output.definition;
  assert.equal(body.revision, 2);
  assert.equal(validateDefinition(definition), true);
  assert.deepEqual(validateFoundationInput(definition.runtime, input), input);
  for (const changed of [
    { volume_bytes: input.volume_bytes - 1 }, { fixture_profile: 'other-fixture' },
    { min_nonzero_mib_blocks: 3877 }, { compare_timeout_seconds: 61 }, { independent_thaw_seconds: 301 },
    { mount_id: 34 }, { fixture_id: randomUUID() }, { source }, { run_tag: randomUUID() },
  ]) {
    assert.throws(() => validateFoundationInput(definition.runtime, { ...input, ...changed }),
      { code: Object.hasOwn(changed, 'run_tag') ? 'foundation_input_invalid' : 'foundation_input_schema_mismatch' });
  }
  const readFile = async request => {
    assert.equal(request.repo, 'perfectuser21/cecelia');
    if (request.path === definition.source.ref) {
      assert.equal(request.revision, definitionRevision);
      return JSON.stringify(backupDefinitionDocument(artifactRevision));
    }
    assert.equal(request.revision, artifactRevision);
    return local(request.path);
  };
  const proof = await prepareDefinitionFreeze(definition, { readFile });
  assert.doesNotThrow(() => assertPreparedFreeze(definition, proof));
  const bindings = proof.bindings.get(definition.activities[0].key);
  const components = [...new Map(bindings.map(({ kind, repo, revision, path, digest }) =>
    [path, { kind, repo, revision, path, digest }])).values()];
  assert.deepEqual(components.map(c => path.basename(c.path)).sort(), ['adapter.mjs', 'profile.json', 'spec.mjs', 'verify.mjs']);
  await assert.rejects(prepareDefinitionFreeze(definition, { readFile: request => request.path.endsWith('/adapter.mjs')
    ? 'changed' : readFile(request) }), /digest不匹配/);

  const machine = 'fixture-host';
  const snapshot = { workflow_id: randomUUID(), workflow_definition_version_id: randomUUID(), snapshot_sha256: 'c'.repeat(64) };
  const workflow = { id: snapshot.workflow_definition_version_id, workflow_id: snapshot.workflow_id,
    payload_sha256: snapshot.snapshot_sha256, payload: { contract: definition,
      activities: [{ slot_key: definition.activities[0].key }] } };
  const release = { target: machine + '/' + definition.key, payload: { workflows: [workflow], components } };
  const profileText = (await local(definition.runtime.profile_ref.path)).toString();
  const profile = parseFoundationProfile(profileText, definition.runtime, release, workflow);
  assert.throws(() => parseFoundationProfile(profileText, definition.runtime,
    { payload: { components: components.filter(c => !c.path.endsWith('/verify.mjs')) } }, workflow),
  { code: 'foundation_dependency_unbound' });

  const root = await mkdtemp(path.join(tmpdir(), 'hk-backup-foundation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { machine_id: machine, bundle_root: path.join(root, 'bundles'), state_root: path.join(root, 'runs') };
  await mkdir(config.state_root, { mode: 0o700 });
  for (const { repo, revision, path: file } of components) {
    const installed = path.join(config.bundle_root, repo, revision, file);
    await mkdir(path.dirname(installed), { recursive: true, mode: 0o700 });
    await writeFile(installed, await local(file));
  }
  const runId = randomUUID();
  const job = { task_id: randomUUID(), run_id: runId, machine_id: machine, input: { ...input, run_tag: runId },
    deadline_ms: Date.now() + 120000, runtime: definition.runtime, release, definition: snapshot };
  const staged = prepareFoundationJob(job, config);
  assert.deepEqual(staged.manifest.run, preparedFoundationRun(job, profile.contract, staged.readyBody.runtime_revision));
  const { createRuntime } = await import(path.join(staged.manifest.profile.cwd, staged.manifest.profile.adapter));
  const runtime = createRuntime({ ...staged.manifest, verifySource: async () => {} });
  const activity = staged.manifest.run.contract.activities[0];
  assert.throws(() => createRuntime({ ...staged.manifest,
    run: { ...staged.manifest.run, input: { ...job.input, run_tag: randomUUID() } } }), /hk_backup_identity_invalid/);
  const wrongMount = { ...job.input, mount_id: 35 };
  assert.deepEqual(await runtime.checkActivity(activity, null, { phase: 'start', input: wrongMount }),
    { verdict: 'fail', reason: 'hk_backup_identity_invalid' });
  assert.equal(compileInvocation(definition, {}, { input }).readiness, 'blocked');
  assert.deepEqual(compileInvocation(definition, {}, { input }).gaps.map(gap => gap.code),
    ['transport_not_connected', 'implementation_not_connected']);
});

function receiptFixture() {
  const input = validationInput();
  const run = { task_id: randomUUID(), run_id: randomUUID(), input };
  const receipt = {
    protocol: 'canvas-hk-backup-evidence-v1', source, volume_bytes: 27648851968, nonzero_mib: 3878,
    lease: { environment: 'hk-vps-staging', permission: 'canvas_hk_backup_isolated_validate',
      task_id: run.task_id, run_id: run.run_id, fixture_id: randomUUID(), mount_id: 34,
      one_time: true, issued_at_ms: 100, expires_at_ms: 500 },
    observations: {
      baseline: { status: 'compare_timeout', compare_limit_ms: 60000, thawed: true, writable: true },
      candidate: { comparison: 'full_byte_compare', compared_bytes: 27648851968,
        compare_limit_ms: 60000, thawed: true, writable: true,
        timings_ms: { scan: 2200, sparse_copy: 10000, flush: 1500, compare: 60000, frozen: 80000 } },
      restoration: { files_checked: 5, file_mismatches: 0, sqlite_checked: 1, sqlite_failures: 0,
        project_quotas: Array.from({ length: 6 }, (_, index) => ({
          project_id: index + 1, actual_quota_bytes: 2048, expected_quota_bytes: 2048, inherit: true,
        })),
        ordinary_uid: 1000, quota_write_errno: 'EDQUOT' },
      failure: { injected: true, automatically_thawed: true, writable: true, thawed_after_ms: 300000 },
      source_change: { injected_after_freeze: true, rejected: true, backup_published: false,
        automatically_thawed: true, writable: true, thawed_after_ms: 50000 },
      thaw_guard: { independent: true, timeout_ms: 300000, termination_signal: 'SIGKILL',
        automatically_thawed: true, writable: true, writable_after_ms: 300000 },
    },
  };
  return { receipt: structuredClone(receipt), run };
}

test('签名、专用权限、一次性租约及恢复和解冻证据缺失均拒绝', async () => {
  const { readSignedReceipt, validateReceipt, verifySourceBytes } = await import(new URL('verify.mjs', directory));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { receipt, run } = receiptFixture();
  const bytes = Buffer.from(JSON.stringify(receipt));
  const signature = sign(null, bytes, privateKey);
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const validateOnMount = (signed, now = 499, mountId = 34) => validateReceipt(signed, run, { mountId, now });
  assert.doesNotThrow(() => validateOnMount(readSignedReceipt(bytes, signature, pem)));
  assert.throws(() => readSignedReceipt(Buffer.concat([bytes, Buffer.from('\n')]), signature, pem), /receipt_signature_invalid/);
  assert.throws(() => validateOnMount(receipt, 500), /lease_invalid/);
  assert.throws(() => validateOnMount(receipt, 499, 35), /lease_invalid/);
  assert.throws(() => verifySourceBytes(Buffer.from('# drift')), /source_drift/);
  for (const [change, reason] of [
    [r => { r.source.blob = '0'.repeat(40); }, /source_drift/],
    [r => { r.lease.permission = 'other-workflow'; }, /lease_invalid/],
    [r => { r.lease.mount_id = 35; }, /lease_invalid/],
    [r => { r.lease.fixture_id = ''; }, /lease_invalid/],
    [r => { r.lease.task_id = randomUUID(); }, /lease_invalid/],
    [r => { r.lease.run_id = randomUUID(); }, /lease_invalid/],
    [r => { r.lease.one_time = false; }, /lease_invalid/],
    [r => { r.nonzero_mib = 3877; }, /fixture_invalid/],
    [r => { r.observations.candidate.comparison = 'hash'; }, /comparison_receipt_invalid/],
    [r => { r.observations.candidate.timings_ms.compare = 60001; }, /comparison_receipt_invalid/],
    [r => { r.observations.restoration.sqlite_failures = 1; }, /restoration_invalid/],
    [r => { r.observations.restoration.file_mismatches = 1; }, /restoration_invalid/],
    [r => { r.observations.restoration.project_quotas.pop(); }, /restoration_invalid/],
    [r => { r.observations.restoration.quota_write_errno = 'ENOSPC'; }, /restoration_invalid/],
    [r => { r.observations.failure.automatically_thawed = false; }, /thaw_invalid/],
    [r => { r.observations.thaw_guard.timeout_ms = 301000; }, /thaw_invalid/],
    [r => { r.observations.source_change.backup_published = true; }, /change_rejection_invalid/],
  ]) {
    const changed = structuredClone(receipt);
    change(changed);
    assert.throws(() => validateOnMount(changed), reason);
  }
});

test('独立解冻须实测强杀后可写，拒绝仅配置计时器与超出300秒的回执', async () => {
  const { validateReceipt } = await import(new URL('verify.mjs', directory));
  const { receipt, run } = receiptFixture();
  const verify = guard => validateReceipt({
    ...receipt, observations: { ...receipt.observations, thaw_guard: guard },
  }, run, { now: 499, mountId: 34 });
  const measured = receipt.observations.thaw_guard;
  assert.doesNotThrow(() => verify(measured));
  for (const value of [300623, 300001, -1, 0, 0.5, '300000', null, undefined]) {
    assert.throws(() => verify({ ...measured, writable_after_ms: value }), /thaw_invalid/);
  }
  for (const patch of [{ termination_signal: 'SIGTERM' }, { termination_signal: undefined },
    { writable: false }, { automatically_thawed: false }, { independent: false }]) {
    assert.throws(() => verify({ ...measured, ...patch }), /thaw_invalid/);
  }
  assert.throws(() => verify({ independent: true, timeout_ms: 300000 }), /thaw_invalid/);
});

test('只读一次性目录必须是独立挂载，拒绝读写挂载和嵌套覆盖', async () => {
  const { assertReadOnlyMount } = await import(new URL('adapter.mjs', directory));
  const line = '34 30 0:42 / /fixture/run ro,nosuid - tmpfs tmpfs ro';
  assert.equal(assertReadOnlyMount(line, '/fixture/run'), 34);
  assert.throws(() => assertReadOnlyMount(line.replace(/^34/, 'invalid'), '/fixture/run'), /mount_not_isolated/);
  assert.throws(() => assertReadOnlyMount(line.replace('/fixture/run', '/fixture'), '/fixture/run'), /mount_not_isolated/);
  assert.throws(() => assertReadOnlyMount(line.replace('ro,nosuid', 'rw,nosuid'), '/fixture/run'), /mount_not_isolated/);
  assert.throws(() => assertReadOnlyMount(line + '\n' + line.replace('/fixture/run ', '/fixture/run/source.img '), '/fixture/run'),
    /mount_not_isolated/);
});

test('逐字节比较覆盖尾块，拒绝最后一个字节变化、源漂移与超时', async t => {
  const { compareVolume, fingerprint } = await import(new URL('verify.mjs', directory));
  const root = await mkdtemp(path.join(tmpdir(), 'hk-backup-volume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'source.img');
  const backupPath = path.join(root, 'backup.img');
  const data = Buffer.from([0, 0, 0, 0, 1, 0, 0, 1, 0, 0]);
  await Promise.all([writeFile(sourcePath, data), writeFile(backupPath, data)]);
  const left = await open(sourcePath);
  const right = await open(backupPath);
  t.after(() => Promise.all([left.close(), right.close()]));
  const expectedFingerprints = await Promise.all([left, right].map(async handle => fingerprint(await handle.stat({ bigint: true }))));
  const options = { volumeBytes: 10, chunkBytes: 4, minNonzero: 1, now: () => 10, expectedFingerprints };
  assert.deepEqual(await compareVolume(left, right, options), { volume_bytes: 10, nonzero_mib: 1, compare_elapsed_ms: 0 });
  let clock = 0;
  await assert.rejects(compareVolume(left, right, { ...options, timeoutMs: 1, now: () => clock++ }), /comparison_deadline/);
  const changingSource = {
    stat: options => left.stat(options),
    async read(...args) {
      if (args[3] === 8) await writeFile(sourcePath, data);
      return left.read(...args);
    },
  };
  await assert.rejects(compareVolume(changingSource, right, options), /volume_changed/);
  const changed = Buffer.from(data);
  changed[changed.length - 1] = 1;
  await writeFile(backupPath, changed);
  const changedFingerprints = await Promise.all([left, right].map(async handle => fingerprint(await handle.stat({ bigint: true }))));
  await assert.rejects(compareVolume(left, right, { ...options, expectedFingerprints: changedFingerprints }), /volume_bytes_mismatch/);
});
