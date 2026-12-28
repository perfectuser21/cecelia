import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest } from '../orchestrator/commander-decision.js';
import { launchIdentity, identityFields } from './managed-coding-exit-identity.js';
import { readCodingSelection } from './coding-pathway-completion.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const text = x => typeof x === 'string' && Boolean(x.trim());
const deny = () => { throw Object.assign(Error('NO_CHANGE_UNCONFIRMED'), { code: 'NO_CHANGE_UNCONFIRMED' }); };

export function validateNoChangeInput(input) {
  if (!input || Object.keys(input).sort().join(',') !== 'authority_claimer,authority_epoch,authority_id,claim_epoch,claimer,report,run_id,task_id'
    || ![input.task_id,input.run_id,input.authority_id].every(x => typeof x === 'string' && uuid.test(x))
    || input.task_id === input.authority_id || !text(input.claim_epoch) || !text(input.authority_epoch)
    || !text(input.claimer) || !text(input.authority_claimer) || input.authority_claimer === input.claimer || typeof input.report !== 'string'
    || Buffer.byteLength(input.report) > 262144) deny();
  let report;
  try { report = JSON.parse(input.report); } catch { deny(); }
  return report;
}

export function verifyNoChangeReport(task, report, reportBytes, liveMain, authorityActor, requestOptions = {}) {
  const p = task.payload, selection = readCodingSelection(task.result?.coding_pathway_selection);
  const request = { kind:'coding', area_id:task.area_id, project_id:task.project_id,
    request_id:p?.director_request_id, title:task.title, goal:task.description, depends_on:p?.depends_on, ...requestOptions };
  if (!selection || !Array.isArray(p?.depends_on) || typeof task.description !== 'string'
    || p.director_request !== true || p.director_request_hash !== digest(request)
    || selection.actor !== task.claimed_by || !sha.test(report?.baseline_sha ?? '')
    || liveMain !== report.baseline_sha || report.schema_version !== 'pstack-no-change-review/v1'
    || report.task_id !== task.id || report.run_id !== p.current_run_id || report.repo !== p.base_repo
    || report.original_base !== p.base_sha || report.request_hash !== p.director_request_hash
    || report.verdict !== 'PASS' || report.no_code_change !== true
    || !Array.isArray(report.pending_criteria) || report.pending_criteria.length !== 0
    || !text(report.verifier) || report.verifier === task.claimed_by
    || report.original_request !== task.description || report.approved_by !== authorityActor
    || report.authorization_review?.decision !== 'allowed' || !text(report.authorization_review?.rationale)
    || report.authorization_review.original_request_sha256 !== hash(task.description)
    || report.core_verification?.conclusion !== 'no_remaining_issue' || report.core_verification?.verifier!==report.verifier
    || !text(report.core_verification?.evidence)
    || !/^[a-f0-9]{64}$/.test(report.core_verification?.evidence_sha256 ?? '')
    || report.applicable_checks_complete!==true || !Array.isArray(report.applicable_checks) || !report.applicable_checks.length
    || !report.applicable_checks.every(check=>check?.verifier===report.verifier && text(check?.command) && check.result==='PASS' && text(check.evidence)
      && /^[a-f0-9]{64}$/.test(check.evidence_sha256 ?? ''))
    || !Array.isArray(report.criteria) || report.criteria.length !== selection.acceptance.length
    || !report.criteria.some(row=>row?.outcome==='pass')
    || !report.criteria.every((row,i) => row?.criterion === selection.acceptance[i]
      && ['pass','not_applicable'].includes(row.outcome) && text(row.evidence) && text(row.reason)
      && /^[a-f0-9]{64}$/.test(row.evidence_sha256 ?? ''))) deny();
  const workspace=report.workspace_inspection;
  if (workspace?.actor!==authorityActor || workspace.repo!==p.base_repo || workspace.branch!==p.branch
    || workspace.head!==p.base_sha || workspace.clean!==true || !text(workspace.path) || !workspace.path.startsWith('/')
    || !text(workspace.evidence) || !/^[a-f0-9]{64}$/.test(workspace.evidence_sha256 ?? '')) deny();
  const evidence=[report.core_verification,workspace,...report.applicable_checks,...report.criteria];
  const review=report.evidence_review;
  if (review?.actor!==authorityActor || review.result!=='PASS' || review.method!=='sha256'
    || !Array.isArray(review.entries) || !review.entries.length
    || !evidence.every(item=>review.entries.some(entry=>entry?.ref===item.evidence
      && entry.sha256===item.evidence_sha256 && entry.verified===true))) deny();
  return { schema_version:'pstack-no-change-verified/v1', task_id:task.id, run_id:p.current_run_id,
    repo:p.base_repo, original_base:p.base_sha, baseline_sha:report.baseline_sha, request_hash:p.director_request_hash,
    verifier:report.verifier, development_actor:task.claimed_by, report_sha256:hash(reportBytes), criteria:report.criteria,
    pending_criteria:[], source:'native_external_independent_review' };
}

/** Caller holds the authority owner lock and transaction. */
export async function lockResearchAuthority(db,input) {
  const { rows: auth } = await db.query(`SELECT a.id FROM tasks a
    JOIN work_routing_receipts ar ON ar.task_id=a.id AND ar.id::text=a.payload->>'routing_receipt_id'
    WHERE a.id=$1 AND a.claimed_at=$2::timestamptz AND a.claimed_by=$3 AND a.status='in_progress'
      AND a.task_type='research' AND a.executor_kind='headed-session'
      AND a.payload->>'headed_manual'='true' AND a.payload->>'work_kind'='coding_review'
      AND NOT (a.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
      AND ar.source='api' AND ar.canonical_task_type='research' AND ar.work_kind='coding_review'
      AND ar.orchestrator='code_review' AND ar.repo IS NULL
      AND NOT EXISTS (SELECT 1 FROM work_routing_receipts newer WHERE newer.supersedes_receipt_id=ar.id)
      AND NOT EXISTS (SELECT 1 FROM projection_commands x WHERE x.entity_id=a.id AND x.entity_type='tasks' AND x.command_type='cancel_requested')
      AND NOT EXISTS (SELECT 1 FROM task_events x WHERE x.task_id=a.id AND x.event_type IN
        ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped')) FOR UPDATE OF a,ar`,
  [input.authority_id,input.authority_epoch,input.authority_claimer]);
  if (auth.length !== 1) deny();
  const leases=await db.query(`SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE`,[input.authority_id]);
  if (leases.rowCount>1) deny();
  if (leases.rowCount===1) {
    const valid=await db.query(`SELECT task_id FROM task_leases WHERE task_id=$1 AND source='claim'
      AND claimer=$2 AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()`,
    [input.authority_id,input.authority_claimer,input.authority_epoch]);
    if (valid.rowCount!==1) deny();
  }
  return leases.rowCount===1;
}

/** Caller owns the transaction; read-only, does not decide status or manufacture authority. */
export async function lockNoChangeSource(db, input, {prResume=false} = {}) {
  const report = validateNoChangeInput(input);
  const authorityHasLease=await lockResearchAuthority(db,input);
  const {rows:[finished]} = await db.query(`SELECT result->'coding_no_change_verification' AS proof FROM tasks
    WHERE id=$1 AND status='completed' FOR UPDATE`,[input.task_id]);
  if (finished?.proof) {
    const prior=finished.proof;
    if (prior.task_id!==input.task_id || prior.run_id!==input.run_id || prior.development_actor!==input.claimer
      || prior.claim_epoch!==input.claim_epoch || prior.authority_task_id!==input.authority_id
      || prior.authority_actor!==input.authority_claimer || prior.authority_epoch!==input.authority_epoch
      || prior.report_sha256!==hash(input.report) || prior.report!==input.report) deny();
    return {replay:prior};
  }
  const { rows } = await db.query(`SELECT t.*,t.claimed_at::text AS claim_epoch_text,
    r.context->'coding_launch' AS coding_launch,r.result->'managed_coding_exit' AS exit_receipt,
    ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')")} AS workspace_resume_inspect,
    w.source_id,w.evidence AS route_evidence FROM tasks t
    JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    JOIN work_routing_receipts w ON w.task_id=t.id AND w.id::text=t.payload->>'routing_receipt_id'
    WHERE t.id=$1 AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz AND r.run_id=$4
      AND t.status='blocked' AND t.blocked_reason='managed_coding_worker_exited'
      AND t.task_type='codex_dev' AND t.executor_kind='external-worker' AND t.claimed_by<>'interactive-dev-skill'
      AND t.payload->>'orchestrator'='codex-bridge' AND t.payload->>'executor'='codex'
      AND t.payload->>'work_kind'='coding_mutation' AND t.payload->>'repo'='cecelia'
      AND t.pr_merged_at IS NULL
      AND ($5::boolean OR (t.pr_url IS NULL AND t.pr_status IS NULL
        AND t.payload->>'pr_url' IS NULL AND t.result->>'pr_url' IS NULL))
      AND NOT (t.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
      AND ($5::boolean OR t.result->'ship_candidate' IS NULL)
      AND t.result->'ship_terminal' IS NULL AND t.result->'coding_no_change_verification' IS NULL
      AND r.status='failed' AND r.ended_at BETWEEN r.started_at AND clock_timestamp()
      AND r.error_message='managed_coding_worker_exited' AND r.result->'exit_code'=r.result#>'{managed_coding_exit,exit_code}'
      AND w.source='api' AND w.canonical_task_type='codex_dev' AND w.work_kind='coding_mutation'
      AND w.orchestrator='codex-bridge' AND w.repo='cecelia'
      AND NOT EXISTS(SELECT 1 FROM work_routing_receipts n WHERE n.supersedes_receipt_id=w.id)
      AND EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.event_type='managed_coding_exit_reconciled'
        AND e.payload=r.result->'managed_coding_exit')
      AND NOT EXISTS(SELECT 1 FROM task_runs x WHERE x.task_id=t.id AND x.run_id<>r.run_id
        AND (x.ended_at IS NULL OR x.ended_at>r.started_at OR x.status NOT IN ('success','failed','timeout','cancelled')))
      AND NOT EXISTS(SELECT 1 FROM callback_queue x WHERE (x.task_id=t.id OR x.run_id=r.run_id) AND x.processed_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM device_locks x WHERE x.locked_by=t.id::text)
      AND NOT EXISTS(SELECT 1 FROM capacity_reservations x WHERE x.task_id=t.id AND x.status IS DISTINCT FROM 'released')
      AND NOT EXISTS(SELECT 1 FROM headed_task_takeovers x WHERE x.task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM kernel_controller_sessions x WHERE x.task_id=t.id AND x.status='active')
      AND NOT EXISTS(SELECT 1 FROM initiative_runs x WHERE x.current_task_id=t.id AND (x.phase IN ('done','failed')) IS NOT TRUE)
      AND NOT EXISTS(SELECT 1 FROM projection_commands x WHERE x.entity_id=t.id AND x.entity_type='tasks' AND x.command_type='cancel_requested')
      AND NOT EXISTS(SELECT 1 FROM task_events x WHERE x.task_id=t.id AND x.event_type IN
        ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))
      AND NOT EXISTS(SELECT 1 FROM task_leases x WHERE x.task_id=t.id AND x.released_at IS NULL) FOR UPDATE OF t,r,w`,
  [input.task_id,input.claimer,input.claim_epoch,input.run_id,prResume]);
  if (rows.length !== 1) deny();
  const task=rows[0], p=task.payload, receipt=task.exit_receipt;
  const identity=launchIdentity(task,input.run_id,task.coding_launch,{allowWorkspaceInspect:task.workspace_resume_inspect===true});
  const modelSelection=task.route_evidence?.director_model_selection;
  if ((modelSelection || Object.hasOwn(p,'director_request_options')) && (!modelSelection
    || ['model','reasoning_effort','coding_task_type'].some(key=>modelSelection[key]!==p[key]))) deny();
  if (!identity || task.source_id !== `director:${task.area_id}:${task.project_id}:${p.director_request_id}`
    || task.route_evidence?.director_machine?.request_hash !== p.director_request_hash
    || task.route_evidence?.director_machine?.task_id !== task.id
    || task.route_evidence?.director_machine?.request_id !== p.director_request_id
    || task.route_evidence?.director_machine?.area_id !== task.area_id
    || task.route_evidence?.director_machine?.project_id !== task.project_id
    || task.route_evidence?.branch !== p.branch || task.route_evidence?.base_sha !== p.base_sha
    || !isDeepStrictEqual(task.route_evidence?.director_coding_scope,p.director_coding_scope)
    || receipt?.schema_version !== 'fleet-coding-inspect/v1' || receipt.status !== 'exited'
    || !identityFields.every(key=>receipt[key]===identity[key]) || receipt.claimed_by!==task.claimed_by
    || receipt.claimed_at!==task.claim_epoch_text || receipt.retry_safe!==false
    || !Number.isInteger(receipt.exit_code) || receipt.exit_code===0
    || !(receipt.signal===null || /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal ?? ''))
    || !Number.isFinite(Date.parse(receipt.observed_at)) || Date.parse(receipt.observed_at)>Date.now()) deny();
  return { task, report, identity, authorityHasLease };
}

const grants = new WeakMap();
export function consumeNoChangeGrant(taskId, grant) {
  const identity = grants.get(grant);
  if (!identity || identity.taskId !== taskId) deny();
  grants.delete(grant);
  return identity;
}

export async function verifyNoChangeGithub(repo, expected, read, branch, originalBase) {
  if (repo !== 'perfectuser21/cecelia' || !sha.test(expected ?? '')
    || !sha.test(originalBase ?? '') || !/^cp-[A-Za-z0-9_-]{1,120}$/.test(branch ?? '')) deny();
  const owner=repo.split('/')[0];
  const [main,required,checks,statuses,ref,pulls]=await Promise.all([
    read(`repos/${repo}/branches/main`),read(`repos/${repo}/branches/main/protection/required_status_checks`),
    read(`repos/${repo}/commits/${expected}/check-runs?per_page=100`),read(`repos/${repo}/commits/${expected}/status?per_page=100`),
    read(`repos/${repo}/git/ref/heads/${branch}`),read(`repos/${repo}/pulls?state=all&head=${owner}:${branch}&per_page=100`),
  ]);
  if (main?.commit?.sha !== expected || (ref !== null && ref?.object?.sha !== originalBase)
    || !Array.isArray(pulls) || pulls.length!==0) deny();
  const contexts=required?.contexts;
  if (!Array.isArray(contexts) || !contexts.length || contexts.some(x=>!text(x))) deny();
  if (!Array.isArray(checks?.check_runs) || !Number.isSafeInteger(checks.total_count)
    || checks.total_count>checks.check_runs.length || !Array.isArray(statuses?.statuses)
    || (statuses.total_count != null && statuses.total_count>statuses.statuses.length)) deny();
  for (const context of contexts) {
    const runs=checks.check_runs.filter(x=>x.name===context).sort((a,b)=>String(b.started_at).localeCompare(String(a.started_at)));
    const state=statuses.statuses.filter(x=>x.context===context).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    if (runs.length) {
      const expectedApp=required.checks?.find(x=>x.context===context)?.app_id;
      if (runs[0]?.head_sha!==expected || runs[0].status!=='completed' || runs[0].conclusion!=='success'
        || (expectedApp != null && expectedApp !== -1 && runs[0].app?.id !== expectedApp)) deny();
    } else if ((required.checks?.find(x=>x.context===context)?.app_id ?? -1)!==-1 || state[0]?.state!=='success') deny();
  }
  return expected;
}
async function githubMain(repo,expected,branch,originalBase,token,fetchFn=globalThis.fetch) {
  const signal=AbortSignal.timeout(3000);
  return verifyNoChangeGithub(repo,expected,async endpoint=>{
    const target=new URL('https://api.github.com');
    const [pathname,search='']=endpoint.split('?');
    target.pathname='/'+pathname; target.search=search;
    if(target.origin!=='https://api.github.com' || target.protocol!=='https:') deny();
    const response=await fetchFn(target,{method:'GET',redirect:'error',
      headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`},signal});
    if(response.status===404 && /\/git\/ref\/heads\//.test(endpoint))return null;
    if(!response.ok)throw Error('github_no_change_unavailable');
    return response.json();
  },branch,originalBase);
}

export async function completeNoChange({pool,input}, {readMain,terminalHook,inspect,readOwners,fetchFn,tokenFn}={}) {
  const report=validateNoChangeInput(input);
  let tokenPromise;
  const readRemote=readMain ?? (async (repo,expected,branch,base)=>{
    const getToken=tokenFn ?? (await import('../github-credentials.js')).resolveGitHubToken;
    const token=await (tokenPromise ??= getToken());
    return githubMain(repo,expected,branch,base,token,fetchFn);
  });
  const owners=readOwners ?? (await import('./slot-ownership-count.js')).runtimeOwners;
  const inspectRun=inspect ?? (await import('../execution-directory/coding-worker.js')).inspectManagedCodingRun;
  const {noRuntimeWriter}=await import('./coding-slot-history.js');
  const db=await pool.connect();
  let receipt,replay=false;
  const begin = async () => {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    for (const id of [input.task_id,input.authority_id].sort()) {
      const gate=await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:' || $1::text,0)) AS acquired WHERE current_setting('transaction_isolation')='read committed'",[id]);
      if (gate.rows[0]?.acquired!==true) deny();
    }
  };
  const checkExit = async source => {
    const live=await inspectRun({pool,...source.identity});
    if (live?.schema_version!=='fleet-coding-inspect/v1' || live.status!=='exited'
      || !identityFields.every(key=>live[key]===source.identity[key]) || live.exit_code!==source.task.exit_receipt.exit_code
      || (live.signal??null)!==source.task.exit_receipt.signal) deny();
  };
  try {
    await begin();
    const initial=await lockNoChangeSource(db,input);
    await db.query('COMMIT');
    if (initial.replay) { receipt=initial.replay; replay=true; }
    else {
      const before=await owners();
      if (!before?.ok) deny();
      await checkExit(initial);
      const director=await import('../workflow-foundation/director.js');
      let options={};
      if (typeof director.directorRequestOptions==='function') options=director.directorRequestOptions(initial.task.payload);
      else if (initial.task.payload.director_request_options != null && Object.keys(initial.task.payload.director_request_options).length) deny();
      if (options == null) deny();
      const p=initial.task.payload;
      const main=await readRemote(p.base_repo,report.baseline_sha,p.branch,p.base_sha);
      receipt=verifyNoChangeReport(initial.task,report,input.report,main,input.authority_claimer,options);
      if (await readRemote(p.base_repo,report.baseline_sha,p.branch,p.base_sha)!==main) deny();
      await checkExit(initial);
      await begin();
      const fresh=await lockNoChangeSource(db,input);
      if (fresh.replay || !isDeepStrictEqual(fresh,initial)) deny();
      const {task}=fresh;
      await db.query('SELECT task_id FROM task_leases WHERE task_id=$1 FOR UPDATE',[task.id]);
      const conflicts=await db.query('SELECT 1 FROM task_leases WHERE task_id=$1 AND released_at IS NULL',[task.id]);
      if (conflicts.rowCount) deny();
      const after=await owners();
      const prior=await db.query('SELECT run_id FROM task_runs WHERE task_id=$1 AND run_id<>$2',[task.id,input.run_id]);
      if (!after?.ok || !noRuntimeWriter(before,after,task.id,input.run_id,Object.fromEntries(prior.rows.map(x=>[x.run_id,true])))) deny();
      const finalLease=await db.query(`SELECT 1 FROM task_leases WHERE task_id=$1 AND source='claim' AND claimer=$2
        AND claimed_at=$3::timestamptz AND released_at IS NULL AND lease_until>clock_timestamp()`,
      [input.authority_id,input.authority_claimer,input.authority_epoch]);
      if (fresh.authorityHasLease ? finalLease.rowCount!==1 : finalLease.rowCount!==0) deny();
      receipt={...receipt,claim_epoch:input.claim_epoch,authority_task_id:input.authority_id,
        authority_actor:input.authority_claimer,authority_epoch:input.authority_epoch,report:input.report};
      const handoff={schema_version:1,task_id:task.id,verdict:'PASS',
        done:receipt.criteria.filter(x=>x.outcome==='pass').map(x=>x.criterion),next_steps:[],artifacts:{pr_urls:[]}};
      const token={}; grants.set(token,{taskId:task.id,runId:input.run_id,claimer:input.claimer,epoch:input.claim_epoch,
        authorityId:input.authority_id,authorityActor:input.authority_claimer,authorityEpoch:input.authority_epoch});
      const {finalizeTask}=await import('./task-terminal.js');
      const final=await finalizeTask(db,task.id,'completed',{onlyIfStatus:'blocked',relay:false,
        noChangeGrant:token,mergeResult:{coding_no_change_verification:receipt,handoff},
        set:{blocked_reason:null,blocked_at:null,blocked_detail:null,error_message:null}});
      if (final.rowCount!==1) deny();
      await db.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'coding_no_change_verified',$2)",
        [task.id,{actor:input.authority_claimer,authority_task_id:input.authority_id,run_id:input.run_id,
          request_hash:receipt.request_hash,report_sha256:receipt.report_sha256,baseline_sha:receipt.baseline_sha}]);
      await db.query('COMMIT');
    }
  } catch (error) { await db.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { db.release(); }
  const notify=terminalHook ?? (await import('./task-terminal.js')).afterTerminalTransition;
  const relay=await notify(pool,input.task_id,'completed');
  return {status:'completed',receipt,...(replay && {replay:true}),...(relay && {relay})};
}
