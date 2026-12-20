import {readFileSync} from 'node:fs';
import {expect, it} from 'vitest';
import {definitionDigest} from '../workflow-authoring/contracts.js';
import {runNativeReconcile} from './workflow-assembly-native.js';
import {nativeSpec} from './workflow-assembly-native-source.js';
import {runWorkflowAssemblyReconcile} from './workflow-assembly-reconcile-runner.js';

const taskId = '11111111-1111-4111-8111-111111111111';
const runId = 'native:assembly:' + 'a'.repeat(64);

function authoringRow() {
  return {
    id: taskId,
    status: 'in_progress',
    tenant_id: 'default',
    payload: {workflow_authoring: true, tenant_id: 'default'},
    result: {workflow_authoring: {
      request: {
        assembly_mode: true,
        registration_protocol: 'definition-freeze-v1',
        execution_protocol: 'workflow-authoring-execution-v1',
      },
      outputs: {compose: {definition: {activities: []}}},
    }},
  };
}

function reconcileDatabase({row = authoringRow(), readinessRow = row, freshRow = row, queryNative} = {}) {
  const writes = [];
  const proofQueries = [];
  const pool = {query: queryNative, connect: async () => ({
    release() {},
    async query(input, parameters) {
      const {text, values} = typeof input === 'string' ? {text: input, values: parameters} : input;
      const nativeResult = queryNative?.({text, values});
      if (nativeResult) return nativeResult;
      if (text.includes('current_database() AS database')) return {rows: [{database: 'fixture_only', schema: 'public'}]};
      if (text.includes('pg_try_advisory_lock')) return {rows: [{locked: true}]};
      if (text.includes("SELECT * FROM tasks WHERE payload->>'workflow_authoring'")) return {rows: [row]};
      if (text.startsWith('SELECT id,tenant_id,status,payload,result FROM tasks')) {
        proofQueries.push('task');
        return {rows: [readinessRow]};
      }
      if (text.startsWith('SELECT current_database() AS name')) {
        proofQueries.push('environment');
        return {rows: [{name: 'fixture_only'}]};
      }
      if (text === 'SELECT * FROM tasks WHERE id=$1 FOR UPDATE') return {rows: [freshRow]};
      if (text.startsWith('UPDATE tasks SET result=')) {
        expect(values[0]).toBe(taskId);
        writes.push(structuredClone(values[1]));
      }
      return {rows: []};
    },
  })};
  return {pool, writes, proofQueries};
}

async function reconcileAndRead(fixture, options = {}) {
  const report = await runWorkflowAssemblyReconcile(fixture.pool, options);
  expect(report).toEqual({checked: 1, skipped_objects: 0, errors: 0});
  expect(fixture.writes).toHaveLength(1);
  return fixture.writes[0].workflow_assembly_reconcile;
}

function expectIdentityBlocked(state) {
  expect(state).toMatchObject({status: 'waiting_resource', qualified: false, resource_condition: 'unknown', resource_refs: []});
  expect(Object.values(state.issues).map(issue => issue.gap.code)).toEqual(['readiness_identity_mismatch']);
}

it('保留真实执行证明在摘要产生前返回的环境拒绝码', async () => {
  const fixture = reconcileDatabase();
  const state = await reconcileAndRead(fixture, {nativeRunId: runId});

  expect(fixture.proofQueries).toEqual(['task', 'environment']);
  expectIdentityBlocked(state);
  expect(state.readiness_observation).toEqual({
    schema_version: 1,
    run_id: runId,
    reason_codes: ['candidate_environment_unsupported'],
    identity_status: 'mismatch',
    checked_at: state.checked_at,
  });
});

it('真实执行证明发现租户冲突时只记录身份不匹配', async () => {
  const readinessRow = {...authoringRow(), tenant_id: 'other'};
  const fixture = reconcileDatabase({readinessRow});
  const state = await reconcileAndRead(fixture, {nativeRunId: runId});

  expect(fixture.proofQueries).toEqual(['task']);
  expectIdentityBlocked(state);
  expect(state.readiness_observation).toEqual({
    schema_version: 1,
    run_id: runId,
    reason_codes: ['readiness_identity_mismatch'],
    identity_status: 'mismatch',
    checked_at: state.checked_at,
  });
});

it('扫描时发现租户列与 payload 冲突，观测保留身份拒绝', async () => {
  const fixture = reconcileDatabase({row: {...authoringRow(), tenant_id: 'other'}});
  const state = await reconcileAndRead(fixture);

  expect(fixture.proofQueries).toEqual([]);
  expectIdentityBlocked(state);
  expect(state.readiness_observation).toMatchObject({
    reason_codes: ['readiness_identity_mismatch'], identity_status: 'mismatch',
  });
});

it('执行证明提前拒绝已撤销的 authoring 权限，对账继续阻断', async () => {
  const fixture = reconcileDatabase({row: {...authoringRow(), status: 'failed'}});
  const state = await reconcileAndRead(fixture);

  expect(fixture.proofQueries).toEqual(['task']);
  expectIdentityBlocked(state);
  expect(state.readiness_observation).toMatchObject({
    reason_codes: ['authoring_authority_revoked'], identity_status: 'mismatch',
  });
});

it('只持久化去重限长的白名单原因和安全的本轮标识', async () => {
  const privateValue = 'fixture-private-value';
  const privateId = runId + '\n';
  const fixture = reconcileDatabase();
  const state = await reconcileAndRead(fixture, {
    nativeRunId: privateId,
    readReadiness: async () => ({
      status: 'blocked',
      message: privateValue,
      input: {value: privateValue},
      gaps: [
        {code: privateValue},
        {code: 'x'.repeat(2048)},
        {code: 'candidate_environment_unsupported', field: privateValue},
        {code: 'candidate_environment_unsupported'},
        {code: 'execution_protocol_required'},
        {code: 'compose_definition_missing'},
        {code: 'candidate_owner_missing'},
        {code: 'authoring_authority_revoked'},
        {code: 'readiness_deadline_exceeded'},
        {code: 'readiness_authorization_required'},
        {code: 'resource_unavailable'},
      ],
    }),
  });

  expectIdentityBlocked(state);
  expect(state.readiness_observation).toEqual({
    schema_version: 1,
    run_id: expect.stringMatching(/^reconcile:assembly:[a-f0-9-]{36}$/),
    reason_codes: [
      'readiness_rejection_unclassified',
      'candidate_environment_unsupported',
      'execution_protocol_required',
      'compose_definition_missing',
      'candidate_owner_missing',
      'authoring_authority_revoked',
      'readiness_deadline_exceeded',
      'readiness_authorization_required',
    ],
    identity_status: 'mismatch',
    checked_at: state.checked_at,
  });
  expect(JSON.stringify(fixture.writes)).not.toContain(privateValue);
  expect(state.readiness_observation.run_id).not.toBe(privateId);
});

it('保留验证通过后的状态与资格，观测没有拒绝原因', async () => {
  const row = authoringRow();
  const digest = definitionDigest(row.result.workflow_authoring.outputs.compose.definition);
  const proof = 'b'.repeat(64);
  const fixture = reconcileDatabase({row});
  const state = await reconcileAndRead(fixture, {readReadiness: async () => ({
    protocol: 'workflow-authoring-execution-v1',
    tenant_id: row.tenant_id,
    definition_sha256: digest,
    target_version: 'candidate:' + digest,
    status: 'verified',
    qualified: true,
    resource_condition: 'ready',
    proof_sha256: proof,
    verification_id: proof,
    gaps: [],
  })});

  expect(state).toMatchObject({status: 'verified', qualified: true, resource_condition: 'ready', verification_id: proof, issues: {}});
  expect(state.readiness_observation).toMatchObject({reason_codes: [], identity_status: 'matched'});
});

it.each([
  ['租户', row => { row.tenant_id = 'other'; }],
  ['定义摘要', row => { row.result.workflow_authoring.outputs.compose.definition.key = 'new-definition'; }],
])('回写前%s变化时整条观测不会持久化', async (_field, change) => {
  const freshRow = authoringRow();
  change(freshRow);
  const fixture = reconcileDatabase({freshRow});

  expect(await runWorkflowAssemblyReconcile(fixture.pool)).toEqual({checked: 0, skipped_objects: 1, errors: 0});
  expect(fixture.proofQueries).toEqual(['task', 'environment']);
  expect(fixture.writes).toEqual([]);
});

function nativeQuery() {
  const revision = 'c'.repeat(40);
  const version = 'native-fixture-version';
  const activity = nativeSpec.activities[0];
  let run;
  function query({text, values}) {
    if (text.startsWith('SELECT w.current_definition_version_id,v.source_commit')) {
      return {rows: [{current_definition_version_id: version, source_commit: revision}]};
    }
    if (text.startsWith('SELECT w.current_definition_version_id AS version_id')) {
      return {rows: [{
        version_id: version,
        payload: {
          protocol: nativeSpec.protocol, contract: nativeSpec,
          activities: [{activity_id: activity.id, reference_id: 'ref', activity_version_id: 'activity-version'}],
        },
        source_commit: revision,
        source_repo: 'perfectuser21/cecelia',
        source_path: 'packages/brain/config/workflow-assembly-native.json',
        schedule: nativeSpec.schedule,
        schedule_workflow_id: nativeSpec.id,
        ops_workflow_id: nativeSpec.id,
        ops_source: 'scheduler',
        ops_job: nativeSpec.schedule.label,
        ops_host: nativeSpec.schedule.host_alias,
      }]};
    }
    if (text.startsWith('SELECT a.contract,av.payload')) return {rows: [{contract: activity, payload: {contract: activity}}]};
    if (text.startsWith('INSERT INTO runs(')) {
      run = {run_id: values[0], workflow_id: values[1], detail: structuredClone(values[5]), started_at: '2026-12-01T10:00:00Z', outcome: 'running'};
      return {rows: [run]};
    }
    if (text.startsWith('UPDATE runs SET detail=jsonb_set')) {
      (run.detail.runner_events ??= []).push(...JSON.parse(values[1]));
      return {rowCount: 1};
    }
    if (text.startsWith("SELECT detail->'runner_events'")) return {rows: [{event: run.detail.runner_events.at(-1)}]};
    if (text.startsWith('SELECT run_id,outcome,detail') || text.startsWith('SELECT detail FROM runs')) return {rows: [run]};
    if (text.startsWith('SELECT * FROM runs')) return {rows: run ? [run] : []};
    if (text.startsWith('SELECT clock_timestamp()::text')) return {rows: [{at: '2026-12-01T10:00:01Z'}]};
    if (text.startsWith('INSERT INTO spans')) return {rows: [{id: 1}]};
    if (text.startsWith('UPDATE runs SET ended_at=')) {
      run = {...run, outcome: values[2], detail: values[4]};
      return {rows: [run]};
    }
  }
  return {query, revision};
}

it('原生入口把真实 owner run ID 写入观测并覆盖传入的内部选项', async () => {
  const {query, revision} = nativeQuery();
  const fixture = reconcileDatabase({queryNative: query});
  const result = await runNativeReconcile(fixture.pool, {request_key: 'fixture-native-run'}, {
    revision,
    readSource: async (_revision, path) => readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8'),
    commanderTransport: async () => { throw Error('fixture_commander_offline'); },
    runnerOptions: {nativeRunId: runId},
  });

  expect(result.report).toEqual({checked: 1, skipped_objects: 0, errors: 0});
  expect(result.native_run_id).toMatch(/^native:assembly:[a-f0-9]{64}$/);
  expect(result.native_run_id).not.toBe(runId);
  expect(result.run.run_id).toBe(result.native_run_id);
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.writes[0].workflow_assembly_reconcile.readiness_observation).toMatchObject({
    run_id: result.run.run_id, reason_codes: ['candidate_environment_unsupported'], identity_status: 'mismatch',
  });
});
