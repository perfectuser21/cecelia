import { workspaceInspectLaunchSql } from './workspace-resume-launch-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import { recheckLegacyExit, legacyExitStillMatches } from './legacy-managed-delivery.js';
import { MANAGED_CONFLICT_SQL, reserveManagedDelivery, checkManagedReservation, confirmManagedExit, recoveryIdentity } from './managed-delivery-recovery.js';
import { createRequire } from 'node:module';
import { lockBlockedMerge } from './blocked-merge-authority.js';
import { blockedHandoff, prepareBlockedMerge, verifyBlockedSnapshot, verifyHost, verifyBlockedReplay } from './blocked-merge-evidence.js';
import { verifyDirectorRuntime } from './director-runtime-proof.js';
import { checkDirectorHandoff, directorCompletion } from './director-delivery.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { readCompletionPr } from './task-completion-pr.js';
import { afterTerminalTransition, finalizeTask } from './task-terminal.js';
import { shippingTerminalMatches, usesShippingEvidence } from './shipping-evidence.js';
import { hasCompleteCodingPathwayEvidence, readShippingEvidence } from './coding-pathway-completion.js';
import { checkCodingDelivery } from './coding-delivery-readback.js';
import { readIndependentE2E } from './poteto-independent-e2e.js';

const grants = createRequire(import.meta.url)('./blocked-merge-grants.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{40}$/;
const PR = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;

function reject(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

async function rejectManaged(pool, taskId, code, detail = {}) {
  await pool.query(
    "INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_delivery_rejected',$2::jsonb,NOW())",
    [taskId, JSON.stringify({ code, ...detail })],
  ).catch(() => {});
  const error = new Error(code);
  error.code = code;
  error.managedAudited = true;
  throw error;
}

async function verifyManagedDelivery(pool, task, { lock = false, inspect, legacyCandidate, snapshot, explicit, freshExit, machineReadReview } = {}) {
  const refuse = (code, detail) => {
    if (!lock && !explicit && !freshExit) return rejectManaged(pool, task.id, code, detail);
    reject(code);
  };
  const runId = task.payload?.current_run_id;
  const candidate = task.result?.ship_candidate;
  const staticValid = task.status === 'in_progress' && task.task_type === 'codex_dev'
    && task.executor_kind === 'external-worker' && typeof task.claimed_by === 'string' && task.claimed_by.trim()
    && task.payload?.director_request === true
    && Number.isFinite(Date.parse(task.claimed_at)) && UUID.test(runId ?? '')
    && candidate?.task_id === task.id && candidate.actor === task.claimed_by
    && candidate.current_run_id === runId;
  if (!staticValid) return refuse('VERIFIED_MERGE_MANAGED_TASK_INELIGIBLE');
  const { rows } = await pool.query(`
    SELECT t.claimed_at::text AS claim_epoch, r.context->'coding_launch' AS launch,
      r.result->'managed_coding_exit' AS receipt, t.pr_url,
      ${workspaceInspectLaunchSql('t','r',"(r.context->'coding_launch')")} AS workspace_resume_inspect,
      EXISTS(SELECT 1 FROM task_events WHERE task_id=t.id AND event_type IN
        ('managed_delivery_deferred','managed_delivery_rejected','managed_delivery_recovery_attempt')) AS prior_delivery,
      ${MANAGED_CONFLICT_SQL}
    FROM tasks t JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
    WHERE t.id=$1 AND t.status='in_progress' AND t.task_type='codex_dev'
      AND t.executor_kind='external-worker' AND t.claimed_by=$2 AND t.claimed_at=$3::timestamptz
      AND t.payload IS NOT DISTINCT FROM $4::jsonb AND t.result IS NOT DISTINCT FROM $5::jsonb
      AND r.status='running' AND r.ended_at IS NULL${lock ? ' FOR UPDATE OF t,r' : ''}`,
  [task.id, task.claimed_by, task.claimed_at, JSON.stringify(task.payload), JSON.stringify(task.result)]);
  if (rows.length !== 1) return refuse('VERIFIED_MERGE_MANAGED_RUN_MISSING');
  const { claim_epoch: claimEpoch, launch, receipt, other_run: otherRun,
    callback_pending: callbackPending, stopped, lease_conflict: leaseConflict } = rows[0];
  const expected = { task_id: task.id, run_id: runId, repo: launch?.repo, branch: task.payload?.branch,
    machine_id: launch?.machine_id, account_id: launch?.account_id };
  const launchValid = ((launch?.schema_version === 'fleet-coding-start/v1'
    && ['accepted', 'already_accepted'].includes(launch.status)) || (rows[0].workspace_resume_inspect === true
      && launch?.schema_version==='fleet-coding-inspect/v1' && ['submitted','running','exited'].includes(launch.status)))
    && Object.entries(expected).every(([key, value]) => typeof value === 'string' && value && launch[key] === value)
    && [launch.repo, `https://github.com/${launch.repo}`].includes(task.payload?.base_repo);
  const legacy = receipt != null && !Object.hasOwn(receipt, 'schema_version') && !Object.hasOwn(receipt, 'status');
  const receiptValid = (legacy || (receipt?.schema_version === 'fleet-coding-inspect/v1' && receipt.status === 'exited'))
    && Number.isInteger(receipt.exit_code) && receipt.exit_code !== 0
    && receipt.claimed_by === task.claimed_by
    && receipt.claimed_at === claimEpoch && receipt.retry_safe === false
    && Number.isFinite(Date.parse(receipt.observed_at)) && Date.parse(receipt.observed_at) <= Date.now()
    && (receipt.signal === null || (typeof receipt.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(receipt.signal)))
    && Object.entries(expected).every(([key, value]) => receipt[key] === value);
  if (!launchValid) {
    return refuse('VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID');
  }
  if (receipt == null) reject('VERIFIED_MERGE_MANAGED_EXIT_PENDING');
  if ((explicit || freshExit) && legacy) reject('VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID');
  if (legacyCandidate !== undefined && (!legacy || !isDeepStrictEqual(candidate, legacyCandidate))) {
    reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
  }
  if (!receiptValid) return refuse('VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID');
  if (otherRun || callbackPending || stopped || leaseConflict) {
    const pending = callbackPending && !otherRun && !stopped && !leaseConflict;
    const code = pending ? 'VERIFIED_MERGE_MANAGED_CALLBACK_PENDING' : 'VERIFIED_MERGE_MANAGED_CONFLICT';
    if (!legacy && !lock && rows[0].prior_delivery) throw Object.assign(new Error(code), { code, managedAudited: true });
    if (pending) reject(code);
    return refuse(code, {
      other_run: otherRun, callback_pending: callbackPending, stopped, lease_conflict: leaseConflict,
    });
  }
  if (lock) {
    if ((!legacy && rows[0].pr_url != null && rows[0].pr_url !== candidate.pr_url)
      || !isDeepStrictEqual(launch, snapshot.launch)
      || !isDeepStrictEqual(receipt, snapshot.receipt)) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
    if (legacy && !await legacyExitStillMatches(pool, task, launch, receipt, snapshot)) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
    if (!legacy) await checkManagedReservation(pool, task.id, snapshot.attempt, task, snapshot);
    return;
  }
  if (legacy) {
    if(machineReadReview)reject('VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID');
    const proof = await recheckLegacyExit(pool, task, launch, receipt, inspect);
    if (!proof) return refuse('VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID');
    return proof;
  }
  return reserveManagedDelivery(pool, task, launch, receipt, freshExit, machineReadReview);
}

function identity(task, evidence) {
  const verification = evidence ? task.result.ship_candidate : task.result?.coding_pathway_verification;
  const match = PR.exec(verification?.pr_url ?? '');
  const base = evidence?.base ?? task.payload?.base_sha;
  const head = verification?.head_sha;
  if (!match || !SHA.test(base ?? '') || !SHA.test(head ?? '') || base === head
    || (task.payload?.base_repo ?? task.result?.ship_candidate?.repo) !== match[1]) reject('VERIFIED_MERGE_IDENTITY_INVALID');
  return { repo: match[1], pr: Number(match[2]), url: verification.pr_url, base, head };
}

function replay(task) {
  const receipt = task?.result?.verified_merge_reconciliation;
  if (task?.status !== 'completed' || receipt?.contract_version !== 'verified-merge-reconciliation/v1'
    || receipt.task_id !== task.id || !SHA.test(receipt.merge_sha ?? '')) return null;
  if (usesShippingEvidence(task.result)) {
    const terminal = task.result.ship_terminal;
    if (!shippingTerminalMatches(task.result) || !hasCompleteCodingPathwayEvidence(task)
      || !['repo','pr_number','pr_url','head_sha','merge_sha'].every(key => receipt[key] === terminal[key])) {
      reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
    }
  }
  return { status: 'completed', merge_sha: receipt.merge_sha, replay: true, receipt };
}

async function reconcileVerifiedMergeInner({
  pool,
  taskId, history, historyGrant = grants[taskId],
  managedDelivery = false, inspect, legacyCandidate, managedRecovery, machineReadReview, freshExit, audit, emitRun,
  verifyDelivery = checkCodingDelivery, verifyDirector, verifyRuntime = verifyDirectorRuntime,
  readIndependent = readIndependentE2E,
  readPr = readCompletionPr,
  verifyCodingEvidence = hasCompleteCodingPathwayEvidence,
  terminalHook = afterTerminalTransition,
} = {}) {
  if (!pool?.query || !pool?.connect || !UUID.test(taskId ?? '')) throw new TypeError('valid taskId and pool are required');
  const historical = history !== undefined;
  const explicit = managedRecovery !== undefined;
  if(machineReadReview!==undefined&&(!explicit||!machineReadReview))throw new TypeError('invalid machine review');
  if (explicit && (!managedDelivery || historical || freshExit || !managedRecovery)) throw new TypeError('invalid managed recovery');
  const direct = historical && historyGrant?.direct;
  const original = (await pool.query(
    'SELECT tasks.*, claimed_at::text AS claimed_at FROM tasks WHERE id=$1', [taskId],
  )).rows[0];
  if (!original) reject('VERIFIED_MERGE_TASK_MISSING');
  const prior = replay(original);
  if (explicit && !isDeepStrictEqual(managedRecovery, prior ? prior.receipt.managed_recovery : recoveryIdentity(original))) {
    reject('VERIFIED_MERGE_MANAGED_IDENTITY_MISMATCH');
  }
  if (prior) {
    if(machineReadReview) {
      const {confirmMachineReplay}=await import('./managed-machine-review.js');
      await confirmMachineReplay(pool,original,prior.receipt,machineReadReview);
    }
    if (historical || ['blocked', 'queued'].includes(prior.receipt.source_status)) {
      const { receipt } = prior;
      const { handoff } = original.result;
      if (!historical || !historyGrant || historyGrant.id !== taskId || receipt.source_status !== (direct ? 'queued' : 'blocked')
        || receipt.source_error !== (direct ? 'expired_requeued' : 'PR_MERGE_UNVERIFIED') || receipt.snapshot !== historyGrant.snapshot
        || receipt.authority_id !== historyGrant.authority_id || receipt.authority_epoch !== historyGrant.authority_epoch
        || handoff?.task_id !== taskId || handoff.verdict !== 'PASS' || handoff.next_steps?.length !== 0
        || !handoff.artifacts?.pr_urls?.includes(receipt.pr_url)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
      if (direct && (receipt.direct?.decision_id !== direct.decision_id || receipt.direct?.receipt_id !== direct.receipt_id
        || receipt.direct?.brain_sha !== history?.deployment?.brain_sha || receipt.direct?.deployment_id !== history?.deployment?.deployment_id
        || original.project_id !== direct.project_id)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
      verifyBlockedReplay(original, historyGrant, history);
    }
    return prior;
  }
  const initial = historical ? prepareBlockedMerge(original, historyGrant, history) : original;
  const snapshot = managedDelivery && await verifyManagedDelivery(pool, initial, { inspect, legacyCandidate, explicit, freshExit, machineReadReview });
  audit.attempt = snapshot?.attempt;
  audit.reservation = snapshot?.reservation;
  if (audit.attempt?.retry) await confirmManagedExit(pool, snapshot, inspect);
  const shipping = usesShippingEvidence(initial.result);
  const evidence = shipping ? readShippingEvidence(initial) : null;
  const complete = shipping ? evidence?.pending_criteria.length === 0
    : historical ? hasCompleteCodingPathwayEvidence(initial) : verifyCodingEvidence(initial);
  if (historical && !complete) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  if (!historical && !managedDelivery && (initial.status !== 'failed' || initial.payload?.error_details?.type !== 'orphan_detected'
    || !complete)) reject('VERIFIED_MERGE_TASK_INELIGIBLE');
  if (managedDelivery && !complete) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  const expected = identity(initial, evidence);
  if (direct && (!shipping || expected.base !== historyGrant.base_sha)) reject('VERIFIED_MERGE_EVIDENCE_INVALID');
  const proof = evidence ?? readIndependent(initial, expected, []);
  if (!shipping && proof?.verdict !== 'PASS') reject('VERIFIED_MERGE_EVIDENCE_INVALID');

  let observed;
  try { observed = await readPr(expected.url); } catch { reject('VERIFIED_MERGE_GITHUB_UNAVAILABLE'); }
  if (managedDelivery && observed?.url===expected.url && observed.state==='OPEN'
    && observed.headRefOid===expected.head) reject('VERIFIED_MERGE_GITHUB_PENDING');
  if (expected.repo === managedRepositories.TOONFLOW.repo
    && (!managedRepositories.matchesToonflowCodingPayload(initial.payload)
      || observed?.baseRefName !== managedRepositories.TOONFLOW.branch
      || observed?.headRefName !== initial.payload.branch || observed?.isCrossRepository !== false)) {
    reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  }
  const mergeSha = observed?.mergeCommit?.oid;
  if (machineReadReview && machineReadReview.merge_sha!==mergeSha)reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  if (observed?.url !== expected.url || observed.state !== 'MERGED'
    || observed.headRefOid !== expected.head || !SHA.test(mergeSha ?? '')
    || !Number.isFinite(Date.parse(observed.mergedAt ?? ''))) reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  if (await verifyDelivery(initial, observed, undefined, evidence?.base).catch(() => false) !== true) reject('VERIFIED_MERGE_GITHUB_MISMATCH');
  const terminal = initial.result?.ship_terminal;
  if (terminal && ((shipping && !shippingTerminalMatches(initial.result))
    || terminal.repo !== expected.repo || terminal.pr_number !== expected.pr
    || terminal.pr_url !== expected.url || terminal.head_sha !== expected.head
    || terminal.pr_state !== 'MERGED' || terminal.merge_sha !== mergeSha)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');

  const receipt = {
    contract_version: 'verified-merge-reconciliation/v1',
    task_id: taskId,
    source_status: original.status,
    ...(snapshot && !snapshot.attempt && { legacy_exit_reverified: true }),
    ...(explicit && { managed_recovery: managedRecovery }),
    ...(machineReadReview && {machine_review_sha256:(await import('./managed-pr-candidate-write.js')).managedCandidateDigest(machineReadReview)}),
    ...(audit.attempt && { attempt_id: audit.attempt.attempt_id }),
    source_error: direct ? 'expired_requeued' : historical ? 'PR_MERGE_UNVERIFIED'
      : managedDelivery ? 'managed_coding_exit' : 'orphan_detected',
    repo: expected.repo,
    pr_number: expected.pr,
    pr_url: expected.url,
    head_sha: expected.head,
    merge_sha: mergeSha,
    merged_at: new Date(observed.mergedAt).toISOString(),
    qa_run_id: proof.qa_run_id ?? null,
    qa_actor: proof.verifier ?? proof.qa_actor ?? null,
    reconciled_at: new Date().toISOString(),
  };
  const mergeResult = { verified_merge_reconciliation: receipt };
  if (historical) {
    Object.assign(receipt, {
      authority_id: historyGrant.authority_id, authority_epoch: historyGrant.authority_epoch,
      snapshot: historyGrant.snapshot, blocked_at: original.blocked_at, blocked_reason: original.blocked_reason,
      host: history,
    });
    mergeResult.handoff = blockedHandoff(initial, receipt);
  }
  if (shipping && !terminal) {
    mergeResult.ship_terminal = {
      schema_version: 1, task_id: taskId, actor: initial.result.ship_candidate.actor,
      repo: expected.repo, pr_number: expected.pr, pr_url: observed.url, head_sha: observed.headRefOid,
      pr_state: observed.state, merge_sha: mergeSha, pending_criteria: proof.pending_criteria,
    };
  }
  if (direct) {
    Object.assign(mergeResult, checkDirectorHandoff(initial, observed, mergeResult));
    receipt.previous_terminal = original.result.ship_terminal;
  } else if (!managedDelivery) {
    Object.assign(mergeResult, await directorCompletion(initial, observed, mergeResult, verifyDirector));
  }
  const client = await pool.connect();
  let completed;
  const runEvents=[];
  try {
    await client.query('BEGIN');
    if (managedDelivery) {
      const owner=await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0)) AS acquired WHERE current_setting('transaction_isolation')='read committed'",[taskId]);
      if(owner.rows[0]?.acquired!==true)reject('VERIFIED_MERGE_MANAGED_OWNER_BUSY');
      await verifyManagedDelivery(client, initial, { lock: true, snapshot });
      Object.assign(mergeResult, await directorCompletion(initial, observed, mergeResult, verifyDirector,
        { recoverManagedHandoff: true, db: client, requireMachineRead: Boolean(snapshot.reservation) }));
      if(snapshot.reservation) {
        const {confirmMachineRead}=await import('./managed-machine-review.js');
        await confirmMachineRead(client,initial,snapshot.reservation,mergeResult.director_delivery);
      }
      if (snapshot.attempt?.retry) await verifyManagedDelivery(client, initial, { lock: true, snapshot });
      const run=await client.query(`SELECT result,error_message FROM task_runs WHERE task_id=$1 AND run_id=$2
        AND status='running' AND ended_at IS NULL AND result->'managed_coding_exit'=$3::jsonb FOR UPDATE`,
        [taskId,initial.payload.current_run_id,JSON.stringify(snapshot.receipt)]);
      if(run.rowCount!==1||!run.rows[0].result||typeof run.rows[0].result!=='object'||Array.isArray(run.rows[0].result))reject('VERIFIED_MERGE_MANAGED_RUN_MISSING');
      const {finishRun}=await import('./task-run.js');
      const ended=await finishRun({taskId,runId:initial.payload.current_run_id,status:'failed',exitCode:snapshot.receipt.exit_code,
        error:run.rows[0].error_message??'managed_coding_worker_exited',result:{managed_coding_exit:snapshot.receipt}},
      {pool:client,strict:true,preserveExistingArtifacts:true,emit:async(...args)=>{runEvents.push(args);}});
      if(!ended.updated)reject('VERIFIED_MERGE_MANAGED_RUN_MISSING');
    }
    let recovery;
    if (historical) {
      const locked = await lockBlockedMerge(client, historyGrant);
      verifyBlockedSnapshot(locked, historyGrant);
      verifyHost(locked.result.ship_candidate, historyGrant, history);
      if (direct) {
        const runtime = await verifyRuntime(locked, observed);
        if (runtime.brain_sha !== history.deployment.brain_sha || runtime.deployment_id !== history.deployment.deployment_id) {
          reject('DIRECTOR_RELEASE_UNVERIFIED');
        }
        receipt.direct = { ...runtime, receipt_id: direct.receipt_id, decision_id: direct.decision_id };
        recovery = await lockBlockedMerge(client, historyGrant);
        verifyHost(locked.result.ship_candidate, historyGrant, history);
      }
      if (initial !== original) {
        const linked = await client.query(
          "UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2::jsonb) WHERE id=$1 AND status=$3",
          [taskId, JSON.stringify(initial.result.ship_candidate), original.status]);
        if (linked.rowCount !== 1) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
      }
    }
    const update = await finalizeTask(client, taskId, 'completed', {
      relay: false,
      onlyIfStatus: original.status,
      codingMergeProof: { prUrl: expected.url, headSha: expected.head, recovery },
      set: {
        pr_url: expected.url,
        pr_status: 'merged',
        pr_merged_at: receipt.merged_at,
        completed_at: 'now',
        ...(historical && { blocked_at: null, blocked_reason: null, blocked_detail: null }),
      },
      mergeResult,
      where: {
        sql: 'payload IS NOT DISTINCT FROM $1::jsonb AND result IS NOT DISTINCT FROM $2::jsonb'
          + (snapshot?.attempt?.retry ? ` AND (EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=tasks.id
            AND l.claimer=tasks.claimed_by AND l.claimed_at=tasks.claimed_at AND l.source='claim'
            AND l.released_at IS NULL AND l.lease_until>clock_timestamp())
            OR NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=tasks.id))` : ''),
        params: [JSON.stringify(initial.payload), JSON.stringify({ ...initial.result, ...(direct && { ship_terminal: original.result.ship_terminal }) })],
      },
      returning: ['result', 'pr_url', 'pr_status', 'pr_merged_at', 'completed_at'],
    });
    if (update.rowCount !== 1) reject('VERIFIED_MERGE_SNAPSHOT_CHANGED');
    completed = update.task;
    if (shipping && (!shippingTerminalMatches(completed.result)
      || completed.result.ship_terminal.merge_sha !== mergeSha)) reject('VERIFIED_MERGE_TERMINAL_CONFLICT');
    await client.query(
      "INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'verified_merge_reconciled',$2::jsonb,NOW())",
      [taskId, JSON.stringify(receipt)],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  for(const event of runEvents)try {await (emitRun??(await import('../event-bus.js')).emit)(...event);}
  catch(error) {console.warn('[verified-merge] run event delivery failed:',error.message);}
  await terminalHook(pool, taskId, 'completed', { sessionId: 'verified-merge-reconciliation' });
  return { status: completed.status, merge_sha: mergeSha, replay: false, receipt };
}

export async function reconcileVerifiedMerge(options = {}) {
  const audit = { enabled: options.managedDelivery && options.managedRecovery === undefined && !options.freshExit };
  try {
    return await reconcileVerifiedMergeInner({ ...options, audit });
  } catch (error) {
    if(audit.reservation) {
      await options.pool.query("INSERT INTO task_events(task_id,event_type,payload,created_at) VALUES($1,'managed_machine_read_failed',$2,clock_timestamp())",
        [options.taskId,{attempt_id:audit.attempt.attempt_id,run_id:audit.attempt.run_id,action_id:audit.reservation.review.action_id,code:error.code??'VERIFIED_MERGE_MANAGED_UNAVAILABLE'}]).catch(()=>{});
    } else if ((audit.attempt || (audit.enabled && !error.managedAudited)) && options.pool?.query && UUID.test(options.taskId ?? '')) {
      const { attempt } = audit;
      const params = [options.taskId, managedDeliveryEventType(error),
        JSON.stringify({ code: error.code ?? 'VERIFIED_MERGE_MANAGED_UNAVAILABLE', attempt_id: attempt?.attempt_id })];
      if (attempt) params.push(attempt.claimer, attempt.claim_epoch, attempt.run_id, attempt.head_sha);
      await options.pool.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
        SELECT $1::uuid,$2,$3::jsonb,NOW() ${attempt ? `FROM tasks WHERE id=$1 AND status='in_progress'
          AND claimed_by=$4 AND claimed_at=$5 AND payload->>'current_run_id'=$6
          AND result#>>'{ship_candidate,head_sha}'=$7` : ''}`, params).catch(() => {});
    }
    throw error;
  }
}

const permanentManagedCodes = new Set([
  'VERIFIED_MERGE_MANAGED_TASK_INELIGIBLE',
  'VERIFIED_MERGE_MANAGED_RUN_MISSING',
  'VERIFIED_MERGE_MANAGED_EVIDENCE_INVALID',
  'VERIFIED_MERGE_MANAGED_CONFLICT',
  'VERIFIED_MERGE_EVIDENCE_INVALID',
  'VERIFIED_MERGE_GITHUB_MISMATCH',
  'DIRECTOR_HANDOFF_EVIDENCE_MISSING',
]);

export function managedDeliveryEventType(error) {
  return permanentManagedCodes.has(error?.code) ? 'managed_delivery_rejected' : 'managed_delivery_deferred';
}
