import { createHmac, randomUUID } from 'node:crypto';
import { inspectCodingLaunch } from '../../execution-directory/coding-worker.js';

// Simulate a lost start response and retain exactly the authenticated Fleet inspect receipt.
export async function seedWorkspaceInspect(db, taskId) {
  const { rows: [row] } = await db.query(`SELECT t.claimed_by,t.claimed_at::text AS epoch,t.payload,
    r.run_id,r.context->'coding_launch' AS launch FROM tasks t
    JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id' WHERE t.id=$1`, [taskId]);
  const { schema_version, status, ...fields } = row.launch;
  const identity = { ...fields, request_nonce: randomUUID() };
  const receipt = { ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'running' };
  const token = randomUUID();
  const signature = createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex');
  const inspected = await inspectCodingLaunch({ endpoint: 'https://worker.fixture', identity, token,
    fetchFn: async () => new Response(JSON.stringify({ receipt, signature })) });
  const manifest = { schema_version: 'managed-workspace-resume/v1', task_id: taskId, new_run_id: row.run_id,
    claimed_by: row.claimed_by, claim_epoch: row.epoch, repo: receipt.repo, branch: receipt.branch,
    base_sha: row.payload.base_sha };
  await db.query(`UPDATE task_runs SET context=jsonb_build_object('workspace_resume_reserved',true,'coding_launch',$2::jsonb)
    WHERE task_id=$1 AND run_id=$3`, [taskId, inspected, row.run_id]);
  await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_workspace_resume_reserved',$2)",
    [taskId, { manifest }]);
  return { manifest, inspected };
}
