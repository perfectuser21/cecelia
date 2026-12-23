import { createHash } from 'node:crypto';
import { isAbsolute, normalize, sep } from 'node:path';
import registry from '../fleet-worker/managed-coding-repositories.cjs';
import { baselineTransaction } from '../../src/execution-directory/baseline-transaction.js';
import { MACHINE_CAPACITY_LOCK_SQL } from '../../src/orchestrator/attempt-machine-capacity.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const mac = 'ed3555dc-4777-446c-bdf0-d928d6a08ef1';
const machine = 'us-mac-m4';
const profiles = Object.values(registry.REGISTERED_PROFILES);
const provenance = 'pstack_registered_coding/v1';
const check = (condition, code) => { if (!condition) throw Error('registered_coding_' + code); };
const directory = path => typeof path === 'string' && isAbsolute(path) && normalize(path) === path
  && !path.endsWith(sep) && !/[\x00-\x1f]/.test(path);
const overlaps = (a,b) => a === b || a.startsWith(b+sep) || b.startsWith(a+sep);

export function checkProductPlan(plan) {
  const fields = ['repo','task_id','actor','node_version_id','release_commit','base_branch','checkout','qa_checkout','qa_image'];
  const credential = plan?.github_credential === 'worker' ? 'github_credential' : 'github_credential_file';
  check(plan && Object.keys(plan).sort().join(',') === [...fields,credential].sort().join(',')
    && registry.FULL_REPO.test(plan.repo) && !registry.codingBaseBranch(plan.repo) && registry.validBaseBranch(plan.base_branch)
    && uuid.test(plan.task_id) && uuid.test(plan.node_version_id) && /^[a-f0-9]{40}$/.test(plan.release_commit)
    && typeof plan.actor === 'string' && /^[^\x00-\x1f]{1,160}$/.test(plan.actor) && plan.actor === plan.actor.trim()
    && directory(plan.checkout) && directory(plan.qa_checkout) && !overlaps(plan.checkout,plan.qa_checkout)
    && /^sha256:[a-f0-9]{64}$/.test(plan.qa_image)
    && (credential === 'github_credential' || directory(plan.github_credential_file)), 'plan_invalid');
  return plan;
}

export function productPlanDigest(plan) {
  checkProductPlan(plan);
  return createHash('sha256').update(JSON.stringify(Object.entries(plan).sort(([a],[b])=>a.localeCompare(b,'en')))).digest('hex');
}

export async function applyRegisteredGrants(pool, plan, receipt, {apply=false}={}) {
  const digest=productPlanDigest(plan);
  check(receipt?.schema_version === 'pstack-worker-enrollment/v1' && receipt.plan_sha256 === digest
    && (receipt.status === 'applied' || !apply && receipt.status === 'planned')
    && typeof receipt.operator === 'string' && !!receipt.operator.trim(), 'host_receipt_invalid');
  const outcome=await baselineTransaction(pool,Date.now()+30_000, async db=>{
    const {rows:[task]}=await db.query('SELECT id,status,claimed_by,result FROM tasks WHERE id=$1 FOR UPDATE',[plan.task_id]);
    check(task?.claimed_by === plan.actor && task.status === 'in_progress', 'task_mismatch');
    await db.query(MACHINE_CAPACITY_LOCK_SQL,[machine]);
    const {rows:[node]}=await db.query(`SELECT v.* FROM execution_nodes n
      JOIN execution_node_versions v ON v.id=n.current_version_id JOIN system_registry r ON r.id=n.machine_registry_id
      WHERE n.canonical_id=$1 AND n.machine_registry_id=$2 AND r.type='machine' AND r.status='active'
        AND v.state='active' AND v.platform='darwin' AND v.identity_mode='legacy-v1'
      FOR UPDATE OF n,v FOR SHARE OF r`,[machine,mac]);
    check(node?.id === plan.node_version_id,'node_version_mismatch');
    await db.query('LOCK TABLE map_scope_repositories IN SHARE MODE');
    const map=await db.query(`SELECT repo,adapter_config FROM map_scope_repositories
      WHERE adapter_config->>'source_repo'=$1 OR repo=ANY($2::text[]) FOR SHARE`,[plan.repo,[plan.repo,plan.repo.split('/')[1]]]);
    check(map.rows.length === 1 && map.rows[0].adapter_config.source_repo === plan.repo
      && [plan.repo,plan.repo.split('/')[1]].includes(map.rows[0].repo),'map_mismatch');
    const {rows:[source]}=await db.query(`SELECT id,expires_at FROM execution_grants
      WHERE node_version_id=$1 AND surface='harness' AND provider='codex' AND account_id='team6'
        AND profile_id='managed-coding' AND repo_scope=ARRAY['perfectuser21/cecelia'] AND state='active'
        AND evidence_task_id IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`,[node.id]);
    check(source,'source_grant_unavailable');
    const prior=await db.query(`SELECT g.*, (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) AS live
      FROM execution_grants g JOIN execution_node_versions v ON v.id=g.node_version_id
      WHERE v.machine_registry_id=$1 AND g.surface='harness' AND g.provider='codex' AND g.account_id='team6'
        AND g.profile_id=ANY($2) AND (cardinality(g.repo_scope)<>1 OR g.repo_scope[1]=$3 OR g.repo_scope[1] ~ '[*?]')
      ORDER BY g.id FOR UPDATE OF g`,[mac,profiles,plan.repo]);
    check(prior.rows.every(g=>g.repo_scope.length===1 && g.repo_scope[0]===plan.repo
      && g.provenance===provenance && g.evidence_task_id===null && g.state==='active' && g.live), 'grant_unavailable');
    const current=prior.rows.filter(g=>g.node_version_id===node.id);
    check(current.every(g=>!source.expires_at || (g.expires_at && +g.expires_at<=+source.expires_at)),'grant_expiry_conflict');
    if (!apply) return {status:'planned',repo:plan.repo,node_version_id:node.id,existing_profiles:current.map(g=>g.profile_id)};
    for (const profile of profiles) {
      if (current.some(g=>g.profile_id===profile)) continue;
      await db.query(`INSERT INTO execution_grants(node_version_id,surface,provider,account_id,repo_scope,profile_id,provenance,state,expires_at)
        SELECT $1,'harness','codex','team6',ARRAY[$2::text],$3,$4,'active',expires_at FROM execution_grants
        WHERE id=$5 AND state='active' AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
      [node.id,plan.repo,profile,provenance,source.id]);
    }
    const {rows}=await db.query(`SELECT id,profile_id FROM execution_grants WHERE node_version_id=$1
      AND surface='harness' AND provider='codex' AND account_id='team6' AND repo_scope=ARRAY[$2::text]
      AND profile_id=ANY($3) AND state='active' AND (expires_at IS NULL OR expires_at>clock_timestamp()) ORDER BY profile_id`,
    [node.id,plan.repo,profiles]);
    check(rows.length===profiles.length,'grant_readback_failed');
    const grant_ids=Object.fromEntries(rows.map(g=>[g.profile_id,g.id]));
    const event={repo:plan.repo,actor:plan.actor,node_version_id:node.id,source_grant_id:source.id,
      release_commit:plan.release_commit,plan_sha256:digest,worker_operator:receipt.operator,grant_ids};
    const priorEvent=task.result?.registered_coding_operations?.find(entry=>entry.plan_sha256===digest);
    if (priorEvent) check(profiles.every(p=>priorEvent.grant_ids?.[p]===grant_ids[p]),'task_receipt_conflict');
    else {
      const saved=await db.query(`UPDATE tasks SET result=jsonb_set(COALESCE(result,'{}'),'{registered_coding_operations}',
        COALESCE(result->'registered_coding_operations','[]')||jsonb_build_array($2::jsonb))
        WHERE id=$1 RETURNING result->'registered_coding_operations' AS operations`,[plan.task_id,event]);
      check(saved.rows[0]?.operations.at(-1)?.plan_sha256===digest,'task_receipt_unconfirmed');
    }
    return {status:'active',...event};
  });
  if (!apply) return outcome;
  if (outcome.requires_reconciliation) return {...outcome,status:'unconfirmed'};
  const {rows}=await pool.query(`SELECT g.id,g.profile_id FROM execution_grants g
    JOIN execution_nodes n ON n.current_version_id=g.node_version_id
    JOIN tasks t ON t.id=$1 AND t.result->'registered_coding_operations' @> jsonb_build_array($2::jsonb)
    WHERE n.canonical_id=$3 AND n.current_version_id=$4 AND g.id=ANY($5::uuid[])
      AND g.repo_scope=ARRAY[$6::text] AND g.state='active' AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())`,
  [plan.task_id,{plan_sha256:digest,grant_ids:outcome.grant_ids},machine,plan.node_version_id,Object.values(outcome.grant_ids),plan.repo]);
  check(rows.length===profiles.length && rows.every(row=>outcome.grant_ids[row.profile_id]===row.id),'post_commit_unconfirmed');
  return outcome;
}
