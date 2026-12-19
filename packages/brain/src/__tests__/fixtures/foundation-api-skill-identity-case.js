import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {expect, it} from 'vitest';
import {foundationHttpFixture} from './workflow-foundation-http.js';
import {preparedFoundationRun} from '../../workflow-foundation/contracts.js';
import {ingestApiWorkflow} from './foundation-notion-inlet.js';

it.each([
  ['单 Agent', 'workflow'], ['单 Agent', 'activity'],
  ['中文生产主子 Agent', 'workflow'], ['中文生产主子 Agent', 'activity'],
])('Notion API %s 派单后替换 %s Skill，原单在启动前失败', async (mode, role) => {
  const split = mode === '中文生产主子 Agent';
  const fixture = await foundationHttpFixture(split ? {apiActivity: true} : {
    nativeChallenge: true, nativeVerifier: false, nativeProvider: 'openai_agents',
  });
  try {
    const {registration, release} = await fixture.publish(split ? {environment: 'production'} : {});
    const pageId = randomUUID();
    const binding = JSON.stringify({[fixture.key]: {
      workflow_id: registration.workflow_id, release_id: release.id,
      tenant_id: randomUUID(), source_tenant_id: 'fixture',
    }});
    const input = split ? {label: '冻结发布版本'} : {challenge: randomUUID()};
    const {taskId} = await ingestApiWorkflow(fixture, pageId, binding, input, split ? randomUUID() : undefined);
    const {profile} = JSON.parse(fixture.profileDocument);
    const paths = split
      ? {workflow: profile.skill_runtime.workflow_skill, activity: profile.skill_runtime.activities.digest.skill}
      : {workflow: profile.workflow_agent.workflow_skill, activity: profile.workflow_agent.support_files[0]};
    const file = paths[role];
    const installed = path.join(fixture.bundle, file);
    const original = createHash('sha256').update(fs.readFileSync(installed)).digest('hex');
    const {rows: published} = await fixture.pool.query(`
      SELECT r.payload->'components' AS components,
             t.payload#>'{foundation_request,runtime,profile_ref}' AS ref
      FROM tasks t JOIN release_versions r ON r.id::text=t.payload#>>'{workflow_definition,release_id}'
      WHERE t.id=$1`, [taskId]);
    expect(published).toHaveLength(1);
    const {components, ref} = published[0];
    expect(paths.workflow).not.toBe(paths.activity);
    for (const skill of Object.values(paths)) {
      expect(components).toContainEqual(expect.objectContaining({
        kind: 'skill', repo: ref.repo, revision: ref.revision, path: skill, digest: 'sha256:' + profile.files[skill],
      }));
    }
    expect(profile.files[file]).toBe(original);
    fs.appendFileSync(installed, '\n不同版本的 Skill\n');
    expect((await fixture.worker(taskId).done).code).toBe(0);
    const {rows} = await fixture.pool.query(`
      SELECT t.status, t.result->'foundation_reconciliation' AS proof,
             r.run_id, r.status AS run_status, r.result->>'launch_state' AS launch_state
      FROM tasks t JOIN task_runs r ON r.task_id=t.id WHERE t.id=$1`, [taskId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'failed', run_status: 'failed', launch_state: 'not_started',
      proof: {run_id: rows[0].run_id, reason_code: 'foundation_worker_source_drift', dbos_status: 'NOT_STARTED'},
    });
    expect(fs.existsSync(path.join(fixture.stateRoot, rows[0].run_id, 'manifest.json'))).toBe(false);
  } finally {
    await fixture.close();
  }
}, 30000);

it('订阅派单不能以仅支持 API 的发布配置登记就绪', async () => {
  const fixture = await foundationHttpFixture({apiActivity: true});
  try {
    const {registration, release} = await fixture.publish({environment: 'production'});
    const binding = JSON.stringify({[fixture.key]: {
      workflow_id: registration.workflow_id, release_id: release.id,
      tenant_id: randomUUID(), source_tenant_id: 'fixture',
    }});
    const {taskId} = await ingestApiWorkflow(fixture, randomUUID(), binding, {label:'订阅'}, randomUUID(), '订阅');
    const machine_id = 'fixture-host';
    const claim = await fixture.request('/workflow-foundation/claim', {machine_id, task_id:taskId, auth_routing:true});
    const {job} = claim.body;
    expect(job.resolved_auth_mode).toBe('subscription');
    const runtime_revision = 'f'.repeat(64);
    const {contract} = JSON.parse(fixture.profileDocument);
    const {definition_sha256} = preparedFoundationRun(job, contract, runtime_revision);
    const ready = await fixture.request('/workflow-foundation/tasks/' + taskId + '/ready', {
      machine_id, run_id: job.run_id, profile_document: fixture.profileDocument,
      runtime_revision, definition_sha256, resolved_auth_mode: job.resolved_auth_mode,
    });
    expect(ready.status).toBe(409);
    expect(JSON.stringify(ready.body)).toContain('foundation_auth_mode_conflict');
    const {rows} = await fixture.pool.query('SELECT result FROM tasks WHERE id=$1', [taskId]);
    expect(rows[0].result.foundation_runner).not.toHaveProperty('run');
  } finally {
    await fixture.close();
  }
});
