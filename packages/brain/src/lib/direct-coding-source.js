import { isDeepStrictEqual } from 'node:util';
import { stepSha256 } from '../../scripts/sync-steps-from-workspace.mjs';

function requireSource(condition) {
  if (!condition) {
    const code = 'VERIFIED_MERGE_SOURCE_INVALID';
    throw Object.assign(new Error(code), { code });
  }
}

async function checkOriginalRoute(db, task, project, receipt, source, branch, base) {
  const { payload } = task;
  requireSource(task.project_id === project && task.area_id === null && task.parent_task_id === null
    && task.trigger_source === 'manual' && task.result?.coding_pathway_selection?.actor === 'interactive-dev-skill'
    && payload.routing_receipt_id === receipt && payload.branch === branch && payload.base_sha === base
    && payload.repo === 'cecelia' && payload.orchestrator === 'headed-session' && payload.requested_task_type === 'dev'
    && !Object.keys(payload).some(key => key.startsWith('director_')));
  const { rows } = await db.query(`
    SELECT id, task_id, source, source_id, work_kind, repo, pipeline, canonical_task_type,
      orchestrator, anchor_generation, supersedes_receipt_id, evidence
    FROM work_routing_receipts WHERE task_id=$1 FOR SHARE`, [task.id]);
  requireSource(isDeepStrictEqual(rows, [{
    id: receipt, task_id: task.id, source: 'api', source_id: source, work_kind: 'coding_mutation',
    repo: 'cecelia', pipeline: 'headed_development', canonical_task_type: 'dev', orchestrator: 'headed-session',
    anchor_generation: 1, supersedes_receipt_id: null, evidence: { source: 'api', branch, base_sha: base },
  }]));
}

export async function lockDirectCodingSource(db, grant, task, authority) {
  const { direct } = grant;
  const candidate = task.result?.ship_candidate;
  const terminal = task.result?.ship_terminal;
  requireSource(task.id === grant.id && authority.id === grant.authority_id
    && candidate?.branch === direct.branch && candidate.actor === 'interactive-dev-skill'
    && terminal?.merge_sha === direct.merge_sha
    && [candidate, terminal].every(item => item.task_id === grant.id && item.repo === 'perfectuser21/cecelia'
      && item.pr_number === direct.pr_number && item.head_sha === direct.head_sha));
  await checkOriginalRoute(db, task, direct.project_id, direct.receipt_id, direct.source_id, direct.branch, direct.base_sha);
  await checkOriginalRoute(db, authority, direct.project_id, direct.authority_receipt_id,
    direct.authority_source_id, direct.authority_branch, direct.authority_base_sha);
  const { rows } = await db.query(`
    SELECT topic,decision,reason FROM decisions
    WHERE id=$1 AND status='active' AND superseded_by IS NULL AND made_by='user'
    FOR SHARE`, [direct.decision_id]);
  requireSource(rows.length === 1 && stepSha256(rows[0]) === direct.decision_sha256);
}
