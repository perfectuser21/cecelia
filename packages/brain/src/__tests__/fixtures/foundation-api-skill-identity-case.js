import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {expect, it} from 'vitest';
import {foundationHttpFixture} from './workflow-foundation-http.js';
import {ingestApiWorkflow} from './foundation-notion-inlet.js';

it.each(['workflow', 'activity'])('Notion API 派单后替换 %s Skill，原单在启动前失败', async role => {
  const fixture = await foundationHttpFixture({
    nativeChallenge: true, nativeVerifier: false, nativeProvider: 'openai_agents',
  });
  try {
    const {registration, release, spec} = await fixture.publish();
    const pageId = randomUUID();
    const binding = JSON.stringify({[fixture.key]: {
      workflow_id: registration.workflow_id, release_id: release.id,
      tenant_id: randomUUID(), source_tenant_id: 'fixture',
    }});
    const {taskId} = await ingestApiWorkflow(fixture, pageId, binding, {challenge: randomUUID()});
    const {profile} = JSON.parse(fixture.profileDocument);
    const file = role === 'workflow' ? profile.workflow_agent.workflow_skill : profile.workflow_agent.support_files[0];
    const installed = path.join(fixture.bundle, file);
    const original = createHash('sha256').update(fs.readFileSync(installed)).digest('hex');
    expect(spec.components).toContainEqual(expect.objectContaining({
      kind: 'skill', path: file, digest: 'sha256:' + original,
    }));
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
