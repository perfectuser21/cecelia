import {expect, it} from 'vitest';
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

function reconcileDatabase({row = authoringRow(), readinessRow = row, freshRow = row, database = 'fixture_only'} = {}) {
  const writes = [];
  const proofQueries = [];
  const pool = {connect: async () => ({
    release() {},
    async query({text, values}) {
      if (text.includes('current_database() AS database')) return {rows: [{database, schema: 'public'}]};
      if (text.includes('pg_try_advisory_lock')) return {rows: [{locked: true}]};
      if (text.includes("SELECT * FROM tasks WHERE payload->>'workflow_authoring'")) return {rows: [row]};
      if (text.startsWith('SELECT id,tenant_id,status,payload,result FROM tasks')) {
        proofQueries.push('task');
        return {rows: [readinessRow]};
      }
      if (text.startsWith('SELECT current_database() AS name')) {
        proofQueries.push('environment');
        return {rows: [{name: database}]};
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
