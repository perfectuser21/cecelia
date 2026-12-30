import {registerHistoricalDelivery} from './historical-delivery.js';
import {machineReadReviewSchema} from '../lib/managed-machine-review.js';
import { F1_RESOLVER } from '../workflow-foundation/director-scope.js';
import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
import { readLatestDispatchRoutingReceipt } from '../lib/dispatch-receipt-authority.js';
import { hasScopedManagedCodingAuthority } from '../lib/managed-project-dispatch.js';
import { readShippingEvidence } from '../lib/coding-pathway-completion.js';
import { usesShippingEvidence } from '../lib/shipping-evidence.js';
import {readCandidateF1Impact} from '../f1-authority-source/candidate-impact.js';
import { readF1AuthorityForTask, readF1Registry, registerF1AuthoritySource } from '../f1-authority-source/source.js';
import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import { requireInternalService, internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { QA_STAGE_SEAL, readIndependentE2E } from '../lib/poteto-independent-e2e.js';
import { hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { recoverDirectorActor } from '../lib/director-actor-recovery.js';
import { readExitedManagedCoding, recoverExitedManagedCoding } from '../lib/managed-coding-exit-targeted.js';
import { reconcileVerifiedMerge } from '../lib/verified-merge-reconciliation.js';
import { saveToonflowPostMerge } from '../lib/toonflow-post-merge.js';
import { saveWorkspacePostMerge } from '../lib/workspace-protected-delivery.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate, verifyGitHubCandidate, verifyHeadedQaCandidate, verifyRegisteredHeadedCandidate, verifyRegisteredWorkerCandidate } from '../lib/managed-github-candidate.js';

const { TOONFLOW, codingBaseBranch, matchesToonflowCodingPayload } = managedRepositories;
const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';
const SHA = /^[a-f0-9]{40}$/;
const recoveryRequest = z.strictObject({
  task_id: z.uuid(),
  machine_read_review: machineReadReviewSchema.optional(),
  managed_recovery: z.strictObject({
    claimer: z.string().trim().min(1), claim_epoch: z.string().min(1),
    run_id: z.uuid(), head_sha: z.string().regex(SHA),
  }),
});
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const toonflowPotetoHeader = 'x-toonflow-poteto-brain-token';
const toonflowQueryKeys = new Set(['repo', 'pr', 'head', 'base', 'task_id', 'retry']);

function toonflowCandidateAuth(method, path) {
  return (req, res, next) => {
    const supplied = req.headers[toonflowPotetoHeader];
    if (supplied === undefined) return internalAuthOrLoopback(req, res, next);

    const scoped = process.env.TOONFLOW_POTETO_BRAIN_TOKEN;
    const internal = process.env.CECELIA_INTERNAL_TOKEN;
    if (req.method !== method || req.path !== path || typeof supplied !== 'string'
      || !scoped || !internal || scoped === internal || Buffer.byteLength(supplied) !== Buffer.byteLength(scoped)
      || !timingSafeEqual(Buffer.from(supplied), Buffer.from(scoped))) {
      return res.status(401).json({ verdict: 'blocked', code: 'TOONFLOW_POTETO_AUTH_REQUIRED' });
    }
    if (Object.entries(req.query).some(([key, value]) => !toonflowQueryKeys.has(key) || typeof value !== 'string')) {
      return res.status(400).json({ verdict: 'blocked', code: 'CODING_MERGE_IDENTITY_INVALID' });
    }
    if (req.query.repo !== TOONFLOW.repo) {
      return res.status(403).json({ verdict: 'blocked', code: 'TOONFLOW_POTETO_REPO_DENIED' });
    }
    return next();
  };
}

function mergeIdentity(query, allowRegistered = false) {
  const { repo, pr, head } = query;
  if (typeof repo !== 'string'
    || (!codingBaseBranch(repo) && !(allowRegistered && GITHUB_REPO.test(repo)))
    || typeof pr !== 'string' || !/^[1-9][0-9]{0,8}$/.test(pr)
    || typeof head !== 'string' || !SHA.test(head)) return null;
  return { repo, pr: Number(pr), head, url: `https://github.com/${repo}/pull/${pr}` };
}

function matchesStageSeal(task, identity, base, proof) {
  const seal = task.result?.[QA_STAGE_SEAL];
  return Boolean(seal) && seal.approval_sha256 === proof.stage_approval_sha256
    && isDeepStrictEqual(seal.approved_criteria, proof.stage_approval_pending_criteria)
    && seal.qa_run_id === proof.qa_run_id && seal.head === identity.head
    && seal.base === base && seal.task_id === task.id && seal.repo === identity.repo
    && seal.pr === identity.pr && seal.pr_url === identity.url;
}

async function verifyWorkspaceStage(pool, task, identity, base, pending, proof) {
  if (!proof.stage_approval_sha256 || !isDeepStrictEqual(proof.stage_approval_pending_criteria, pending)) return false;
  return verifyHeadedQaCandidate(pool, task, identity, base);
}

function requiresWorkspaceStage(task, identity, pending, proof) {
  return identity.repo === WORKSPACE_REPO && (Boolean(proof.stage_approval_sha256)
    || (task.task_type === 'dev' && task.executor_kind === 'headed-session' && pending?.length > 0));
}

// 与任务详情使用相同的只读权限，只返回合并所需的已核验身份。
export function workspaceWatchdogReceipt({ pool }) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { taskId } = req.params;
    const { pr, head, base } = req.query;
    const identity = mergeIdentity({ repo: WORKSPACE_REPO, pr, head });
    if (!UUID.test(taskId) || !identity || typeof base !== 'string' || !SHA.test(base)) {
      return res.status(400).json({ code: 'CODING_MERGE_IDENTITY_INVALID' });
    }
    try {
      const { rows: [task] } = await pool.query(
        'SELECT id, status, claimed_by, task_type, executor_kind, payload, result FROM tasks WHERE id = $1', [taskId],
      );
      if (!task) return res.status(404).json({ code: 'CODING_MERGE_TASK_MISSING' });
      const receipt = verifyCodingMergeCandidate(task, identity);
      if (usesShippingEvidence(task.result)) {
        const report = receipt && readShippingEvidence(task);
        if (!report || report.base !== base || report.pending_criteria.length || !task.payload.branch
          || !await verifyGitHubCandidate(identity, base, task.payload.branch)) {
          return res.status(409).json({ code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
        }
        return res.json({ task_id: task.id, ...identity, base, verifier: report.verifier });
      }
      const proof = receipt && readIndependentE2E(task, { ...identity, base }, receipt.pending_criteria);
      const scoped = proof && requiresWorkspaceStage(task, identity, receipt.pending_criteria, proof);
      if (!proof || (scoped
        ? !matchesStageSeal(task, identity, base, proof)
          || !await verifyWorkspaceStage(pool, task, identity, base, receipt.pending_criteria, proof)
        : !await verifyGitHubCandidate(identity, base))) {
        return res.status(409).json({ code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
      }
      return res.json({ task_id: task.id, repo: identity.repo, pr: identity.pr, head, base,
        verdict: proof.verdict, qa_run_id: proof.qa_run_id });
    } catch {
      return res.status(503).json({ code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
}

async function withTaskTransaction(pool,taskId,action){
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
    const result=await action(db);
    await db.query('COMMIT');
    return result;
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}
const reply=(status,body)=>({status,body});
export function createCodingCandidateHandler({ pool, transaction = withTaskTransaction,
  readCandidateImpact = readCandidateF1Impact, verifyPull = verifyGitHubCandidate,
  verifyScopedAuthority = hasScopedManagedCodingAuthority, readScopeReceipt = readLatestDispatchRoutingReceipt }) {
  return (independent, action) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = mergeIdentity(req.query, req.query.base !== undefined && (!independent || hasRegisteredGrants(req.query.repo)));
    const registeredRepo = identity && !codingBaseBranch(identity.repo);
    const { base, retry } = req.query;
    const toonflow = identity?.repo === TOONFLOW.repo;
    const verifyBase = !independent && (base !== undefined || toonflow);
    const taskId = req.query.task_id;
    if (!identity || ((independent || verifyBase) && (typeof base !== 'string' || !SHA.test(base)))
      || (taskId !== undefined && (typeof taskId !== 'string' || !UUID.test(taskId)))
      || retry !== undefined) {
      return res.status(400).json({ verdict: 'blocked', code: 'CODING_MERGE_IDENTITY_INVALID' });
    }
    try {
      const rows = await findCodingMergeCandidates(pool, identity, verifyBase);
      if (rows.length !== 1) return res.status(409).json({
        verdict: 'blocked', code: rows.length ? 'CODING_MERGE_TASK_AMBIGUOUS' : 'CODING_MERGE_CANDIDATE_MISSING',
      });
      if (taskId !== undefined && rows[0].id !== taskId) {
        return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_TASK_ID_MISMATCH' });
      }
      const registered = rows[0].result?.ship_candidate;
      if (verifyBase && (registered?.pr_url === identity.url
        || (registered?.repo === identity.repo && String(registered.pr_number) === String(identity.pr)))
        && typeof registered.head_sha === 'string' && SHA.test(registered.head_sha) && registered.head_sha !== identity.head) {
        return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_HEAD_MISMATCH' });
      }
      const receipt = verifyCodingMergeCandidate(rows[0], identity);
      if (!receipt) return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_UNVERIFIED' });
      const payload = rows[0].payload;
      const direct = rows[0].result?.independent_e2e?.schema_version === 'poteto-direct-cli-e2e/v1';
      const verifyGitHub = verifyBase || independent;
      const registeredWorker = registeredRepo && rows[0].task_type === 'codex_dev';
      if ((toonflow && (rows[0].task_type !== 'codex_dev'
          || !matchesToonflowCodingPayload(payload) || payload.base_sha !== base))
        || (registeredWorker && !await verifyRegisteredWorkerCandidate(pool, rows[0], identity, base))
        || (registeredRepo && !registeredWorker && !await verifyRegisteredHeadedCandidate(pool, rows[0], identity, base))
        || (!registeredRepo && verifyGitHub && !await verifyPull(identity, base, (direct || toonflow) ? payload.branch : undefined))) {
        return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH' });
      }
      const decide = async (db, task, authority) => {
        if (action === 'authority') return reply(200, { ...receipt, base, authority });
        if (usesShippingEvidence(task.result) && (independent || authority)) {
          const report = readShippingEvidence(task);
          if (!report || report.base !== base || report.pending_criteria.length) {
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
          }
          return reply(200, { ...receipt, independent: report });
        }
        if (independent || authority) {
          const proof = readIndependentE2E(task, { ...identity, base }, receipt.pending_criteria, authority);
          if (!proof) {
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED',
              ...(authority && { f1_required: true, candidate: { ...receipt, base } }) });
          }
          const approval = proof.stage_approval_sha256;
          const scoped = requiresWorkspaceStage(task, identity, receipt.pending_criteria, proof);
          if ((scoped && !await verifyWorkspaceStage(db, task, identity, base, receipt.pending_criteria, proof))
            || (approval && !matchesStageSeal(task, identity, base, proof))) {
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
          }
          return reply(200, { ...receipt, independent: proof, ...(authority && { f1_required: true, base }) });
        }
        return reply(200, verifyBase ? { ...receipt, base } : receipt);
      };
      const guarded = async () => {
        const impact = await readCandidateImpact(pool, { ...identity, base });
        if (typeof impact?.required !== 'boolean') return reply(409, { verdict: 'blocked', code: 'F1_CANDIDATE_IMPACT_UNAVAILABLE' });
        return transaction(pool, rows[0].id, async db => {
          const current = await findCodingMergeCandidates(db, identity, verifyBase, { includeF1: true });
          if (current.length !== 1) return reply(409, { verdict: 'blocked',
            code: current.length ? 'CODING_MERGE_TASK_AMBIGUOUS' : 'CODING_MERGE_CANDIDATE_MISSING' });
          const { canonical_f1_required, canonical_f1_route_valid, ...fresh } = current[0];
          const { canonical_f1_required: _priorRequired, canonical_f1_route_valid: _priorValid, ...prior } = rows[0];
          if (!isDeepStrictEqual(fresh, prior) || !verifyCodingMergeCandidate(fresh, identity)) {
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_CHANGED' });
          }
          if (canonical_f1_route_valid !== true || typeof canonical_f1_required !== 'boolean') {
            return reply(409, { verdict: 'blocked', code: 'F1_AUTHORITY_UNAVAILABLE' });
          }
          const scope = current[0].payload?.director_coding_scope;
          if (current[0].task_type === 'codex_dev' || scope?.domain_version != null) {
            const route = await readScopeReceipt(db, current[0], { latest: true, lock: true });
            const frozen = route?.evidence?.director_coding_scope;
            const restricted = scope?.domain_version != null || frozen?.domain_version != null
              || current[0].payload?.branch?.startsWith('cp-f1scope-');
            if (restricted && (!route || route.superseded === true)) {
              return reply(409, { verdict: 'blocked', code: 'DIRECTOR_F1_SCOPE_UNAVAILABLE' });
            }
            if (restricted) {
              const evidence = impact.provenance;
              if (frozen?.resolver !== F1_RESOLVER || frozen.domain_version !== 1
                || !isDeepStrictEqual(scope, frozen) || !await verifyScopedAuthority(db, current[0])) {
                return reply(409, { verdict: 'blocked', code: 'DIRECTOR_F1_SCOPE_UNAVAILABLE' });
              }
              if (evidence?.kind !== 'github_pr_files' || evidence.repo !== identity.repo || evidence.pr !== identity.pr
                || evidence.head_revision !== identity.head || evidence.base_revision !== base
                || !f1WriteSetContains(frozen, evidence.changed_files)) {
                return reply(409, { verdict: 'blocked', code: 'DIRECTOR_F1_SCOPE_VIOLATION' });
              }
            }
          }
          const required = canonical_f1_required || impact.required;
          if (required) {
            if (!base || (impact.provenance?.base_revision && impact.provenance.base_revision !== base)) {
              return reply(400, { verdict: 'blocked', code: 'CODING_MERGE_IDENTITY_INVALID' });
            }
            await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['existing-factory-consumer-evidence']);
            await readF1Registry(db, { lock: true });
          }
          const authority = await readF1AuthorityForTask(db, { ...current[0], canonical_f1_required: required });
          if (required && !authority) return reply(409, { verdict: 'blocked', code: 'F1_AUTHORITY_UNAVAILABLE' });
          return decide(db, current[0], authority);
        });
      };
      const decision = identity.repo === 'perfectuser21/cecelia' ? await guarded() : await decide(pool, rows[0], null);
      return res.status(decision.status).json(decision.body);
    } catch (error) {
      if (error.code?.startsWith('F1_')) return res.status(error.status ?? 409).json({ verdict: 'blocked', code: error.code });
      return res.status(503).json({ verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
}

export function createCodingMergeGateRouter({ pool,
  f1SourceOptions = {}, transaction = withTaskTransaction, readCandidateImpact = readCandidateF1Impact,
  verifyPull = verifyGitHubCandidate, verifyScopedAuthority = hasScopedManagedCodingAuthority,
  readScopeReceipt = readLatestDispatchRoutingReceipt, noChangeOptions = {}, managedResumeOptions = {}, managedWorkspaceResumeOptions = {}, managedPrUpdateOptions = {}, managedPrMergeOptions = {}, managedPrReviewOptions = {},
  openPrRecoveryOptions = {}, historicalDeliveryOptions = {}, reconcileMerge = reconcileVerifiedMerge }) {
  const router = Router();
  const candidate = createCodingCandidateHandler({ pool, transaction, readCandidateImpact,
    verifyPull, verifyScopedAuthority, readScopeReceipt });
  const limiter = rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
  registerHistoricalDelivery(router,pool,limiter,historicalDeliveryOptions);
  router.get('/no-change/authority/:taskId', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!UUID.test(req.params.taskId)) return res.status(400).json({code:'NO_CHANGE_IDENTITY_INVALID'});
    try {
      const {rows}=await pool.query(`SELECT a.id AS task_id,a.claimed_by AS claimer,
        a.claimed_at::text AS authority_epoch,a.status,ar.id AS routing_receipt_id
        FROM tasks a JOIN work_routing_receipts ar ON ar.task_id=a.id AND ar.id::text=a.payload->>'routing_receipt_id'
        WHERE a.id=$1 AND a.status='in_progress' AND a.task_type='research' AND a.executor_kind='headed-session'
          AND a.claimed_by IS NOT NULL AND a.claimed_at IS NOT NULL AND a.payload->>'headed_manual'='true'
          AND a.payload->>'work_kind'='coding_review' AND ar.source='api'
          AND ar.canonical_task_type='research' AND ar.work_kind='coding_review' AND ar.orchestrator='code_review' AND ar.repo IS NULL
          AND NOT (a.payload ?| ARRAY['stop_requested','cancel_requested','owner_hold'])
          AND NOT EXISTS(SELECT 1 FROM work_routing_receipts newer WHERE newer.supersedes_receipt_id=ar.id)
          AND (SELECT count(*) FROM task_leases l WHERE l.task_id=a.id)<=1
          AND NOT EXISTS(SELECT 1 FROM task_leases l WHERE l.task_id=a.id AND NOT COALESCE(
            l.source='claim' AND l.claimer=a.claimed_by AND l.claimed_at=a.claimed_at
            AND l.released_at IS NULL AND l.lease_until>clock_timestamp(),false))
          AND NOT EXISTS(SELECT 1 FROM projection_commands x WHERE x.entity_id=a.id AND x.entity_type='tasks'
            AND x.command_type='cancel_requested')
          AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=a.id AND e.event_type IN
            ('stop_requested','cancel_requested','owner_hold','owner_stop','user_stopped'))`,[req.params.taskId]);
      return rows.length===1 ? res.json(rows[0]) : res.status(409).json({code:'NO_CHANGE_AUTHORITY_UNCONFIRMED'});
    } catch { return res.status(503).json({code:'NO_CHANGE_UNAVAILABLE'}); }
  });
  router.post('/no-change/complete', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { completeNoChange } = await import('../lib/no-change-review.js');
      const result = await completeNoChange({pool,input:req.body},noChangeOptions);
      return res.json(result);
    } catch (error) {
      return res.status(error?.code === 'NO_CHANGE_UNCONFIRMED' ? 409 : 503)
        .json({code:error?.code === 'NO_CHANGE_UNCONFIRMED' ? error.code : 'NO_CHANGE_UNAVAILABLE'});
    }
  });

  router.get('/f1-authority/registry', limiter, internalAuthOrLoopback, async (_req, res) => {
    try { res.json(await readF1Registry(pool)); }
    catch (error) { res.status(error.status ?? 503).json({ code: error.code ?? 'F1_REGISTRY_UNAVAILABLE' }); }
  });
  router.post('/f1-authority/sources', limiter, internalAuthOrLoopback, async (req, res) => {
    try { res.json(await registerF1AuthoritySource(pool, req.body, f1SourceOptions)); }
    catch (error) { res.status(error.status ?? 503).json({ code: error.code ?? 'F1_SOURCE_UNAVAILABLE' }); }
  });
  router.get('/candidate/authority', limiter, internalAuthOrLoopback, candidate(true, 'authority'));
  router.get('/candidate', limiter, toonflowCandidateAuth('GET', '/candidate'), candidate(false));
  router.get('/candidate/independent', limiter, toonflowCandidateAuth('GET', '/candidate/independent'), candidate(true));
  router.post('/candidate/independent/post-merge', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await saveToonflowPostMerge({ pool, taskId: req.body?.task_id,
        proof: req.body?.post_merge });
      return result ? res.json({ verdict: 'pass', task_id: req.body.task_id, ...result })
        : res.status(409).json({ code: 'TOONFLOW_POST_MERGE_UNVERIFIED' });
    } catch (error) {
      return error instanceof TypeError ? res.status(400).json({ code: 'TOONFLOW_POST_MERGE_INPUT_INVALID' })
        : res.status(503).json({ code: 'TOONFLOW_POST_MERGE_UNAVAILABLE' });
    }
  });
  router.post('/candidate/independent/workspace/post-merge', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await saveWorkspacePostMerge({ pool, taskId: req.body?.task_id,
        proof: req.body?.post_merge });
      return result ? res.json({ verdict: 'pass', task_id: req.body.task_id, ...result })
        : res.status(409).json({ code: 'WORKSPACE_POST_MERGE_UNVERIFIED' });
    } catch (error) {
      return error instanceof TypeError ? res.status(400).json({ code: 'WORKSPACE_POST_MERGE_INPUT_INVALID' })
        : res.status(503).json({ code: 'WORKSPACE_POST_MERGE_UNAVAILABLE' });
    }
  });
  router.get('/managed-exit/update-pr-branch', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control','no-store');
    if(Object.keys(req.query).some(k=>!['task_id','old_head','action_id'].includes(k)))return res.status(400).json({code:'MANAGED_PR_UPDATE_INPUT_INVALID'});
    try {
      const {readManagedPrUpdateStatus}=await import('../lib/managed-pr-update.js');
      const result=await readManagedPrUpdateStatus(pool,{taskId:req.query.task_id,oldHead:req.query.old_head,actionId:req.query.action_id});
      return res.status(result.status==='not_found'?404:200).json(result);
    } catch(error) {
      return error.code==='MANAGED_PR_UPDATE_UNCONFIRMED'?res.status(409).json({code:'MANAGED_PR_UPDATE_UNCONFIRMED'})
        :res.status(503).json({code:'MANAGED_PR_UPDATE_UNAVAILABLE'});
    }
  });
  router.get('/managed-pr-merge',limiter,requireInternalService,async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!['action_id,task_id','run_id,task_id'].includes(Object.keys(req.query).sort().join(',')))return res.status(400).json({code:'MANAGED_PR_MERGE_INPUT_INVALID'});
    try {const {readManagedPrMergeStatus}=await import('../lib/managed-pr-merge.js');
      const result=await readManagedPrMergeStatus(pool,{taskId:req.query.task_id,actionId:req.query.action_id,runId:req.query.run_id});
      return res.status(result.status==='not_found'?404:200).json(result);
    } catch {return res.status(409).json({code:'MANAGED_PR_MERGE_UNCONFIRMED'});}
  });
  router.post('/managed-pr-merge',limiter,requireInternalService,async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {const {mergeManagedPr}=await import('../lib/managed-pr-merge.js');
      const result=await mergeManagedPr({pool,input:req.body},managedPrMergeOptions);
      return res.status(result.status==='pending'?202:200).json(result);
    } catch {return res.status(409).json({code:'MANAGED_PR_MERGE_UNCONFIRMED'});}
  });
  router.post('/managed-pr-review',limiter,requireInternalService,async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {const {authorizeManagedPrReview}=await import('../lib/managed-pr-review.js');
      return res.json(await authorizeManagedPrReview({pool,input:req.body},managedPrReviewOptions));
    } catch {return res.status(409).json({code:'MANAGED_PR_REVIEW_UNCONFIRMED'});}
  });
  router.post('/managed-exit/:taskId/open-pr-recover', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control','no-store');
    const schema=z.strictObject({claimer:z.string().trim().min(1),claim_epoch:z.string().min(1),run_id:z.uuid(),head_sha:z.string().regex(SHA)});
    if(!UUID.test(req.params.taskId)||!schema.safeParse(req.body).success)return res.status(400).json({code:'MANAGED_EXIT_INPUT_INVALID'});
    try {
      const {recoverOpenPrCandidateExit}=await import('../lib/managed-coding-open-pr-recovery.js');
      const result=await recoverOpenPrCandidateExit({pool,taskId:req.params.taskId,expected:req.body},openPrRecoveryOptions);
      return res.status(result.status==='blocked'?200:409).json(result);
    } catch {return res.status(503).json({code:'MANAGED_EXIT_UNAVAILABLE'});}
  });
  router.get('/managed-exit/:taskId/open-pr-history', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control','no-store');
    if(!UUID.test(req.params.taskId))return res.status(400).json({code:'MANAGED_EXIT_INPUT_INVALID'});
    try {
      const {readOpenPrExitHistory}=await import('../lib/managed-coding-open-pr-recovery.js');
      return res.json(await readOpenPrExitHistory(pool,req.params.taskId));
    } catch {return res.status(503).json({code:'MANAGED_EXIT_UNAVAILABLE'});}
  });
  router.get('/managed-exit/:taskId', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!UUID.test(req.params.taskId)) return res.status(400).json({ code: 'MANAGED_EXIT_INPUT_INVALID' });
    try {
      const result = await readExitedManagedCoding(pool, req.params.taskId);
      return result ? res.json(result) : res.status(404).json({ code: 'MANAGED_EXIT_NOT_FOUND' });
    } catch { return res.status(503).json({ code: 'MANAGED_EXIT_UNAVAILABLE' }); }
  });
  router.post('/managed-exit/update-pr-branch', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control','no-store');
    try {
      const {updateManagedPrBranch}=await import('../lib/managed-pr-update.js');
      const result=await updateManagedPrBranch({pool,input:req.body},managedPrUpdateOptions);
      return res.status(result.status==='pending'?202:200).json(result);
    } catch(error) {
      return ['MANAGED_PR_UPDATE_UNCONFIRMED','MANAGED_WORKSPACE_RESUME_UNCONFIRMED','NO_CHANGE_UNCONFIRMED'].includes(error.code)
        ? res.status(409).json({code:'MANAGED_PR_UPDATE_UNCONFIRMED'})
        : res.status(503).json({code:'MANAGED_PR_UPDATE_UNAVAILABLE'});
    }
  });
  router.post('/managed-exit/activate-workspace-resume', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control','no-store');
    try {
      const {activateManagedWorkspaceResume}=await import('../lib/managed-workspace-resume.js');
      const result=await activateManagedWorkspaceResume({pool,input:req.body},managedWorkspaceResumeOptions);
      return res.status(result.status==='unknown'?202:200).json(result);
    } catch(error) {
      return ['MANAGED_WORKSPACE_RESUME_UNCONFIRMED','NO_CHANGE_UNCONFIRMED'].includes(error.code)
        ? res.status(409).json({code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'})
        : res.status(503).json({code:'MANAGED_WORKSPACE_RESUME_UNAVAILABLE'});
    }
  });
  router.post('/managed-exit/activate-resume', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { activateManagedResume } = await import('../lib/managed-resume.js');
      return res.json(await activateManagedResume({pool, input:req.body}, managedResumeOptions));
    } catch (error) {
      if (['MANAGED_RESUME_UNCONFIRMED','NO_CHANGE_UNCONFIRMED'].includes(error.code))
        return res.status(409).json({code:'MANAGED_RESUME_UNCONFIRMED'});
      return res.status(503).json({code:'MANAGED_RESUME_UNAVAILABLE'});
    }
  });
  router.post('/managed-exit/recover', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const schema = z.strictObject({ task_id: z.uuid(), claimer: z.string().trim().min(1),
      claim_epoch: z.string().min(1), run_id: z.uuid() });
    if (!schema.safeParse(req.body).success) return res.status(400).json({ code: 'MANAGED_EXIT_INPUT_INVALID' });
    const { task_id: taskId, ...request } = req.body;
    try {
      const result = await recoverExitedManagedCoding({ pool, taskId, request });
      return res.status(result.status === 'blocked' ? 200 : 409).json(result);
    } catch { return res.status(503).json({ code: 'MANAGED_EXIT_UNAVAILABLE' }); }
  });
  router.post('/director-actor/recover', limiter, requireInternalService, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const receipt = await recoverDirectorActor(pool, req.body);
      return receipt ? res.json(receipt) : res.status(409).json({ code: 'DIRECTOR_ACTOR_CONFLICT' });
    } catch (error) {
      if (error.message === 'director_actor_input_invalid') return res.status(400).json({ code: 'DIRECTOR_ACTOR_INPUT_INVALID' });
      if (error.code === '55P03') return res.status(409).json({ code: 'DIRECTOR_ACTOR_CONFLICT' });
      return res.status(503).json({ code: 'DIRECTOR_ACTOR_UNAVAILABLE' });
    }
  });
  router.post('/reconcile', limiter, (req, res, next) => {
    const authenticate = req.body?.history === undefined && req.body?.managed_recovery === undefined && req.body?.machine_read_review === undefined
      ? internalAuthOrLoopback : requireInternalService;
    return authenticate(req, res, next);
  }, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const explicit = req.body?.managed_recovery !== undefined;
      if ((explicit || req.body?.machine_read_review !== undefined) && !recoveryRequest.safeParse(req.body).success) throw new TypeError('invalid managed recovery');
      const result = await reconcileMerge({ pool, taskId: req.body?.task_id, history: req.body?.history,
        ...(explicit && { managedDelivery: true, managedRecovery: req.body.managed_recovery }),
        ...(req.body?.machine_read_review && {machineReadReview:req.body.machine_read_review}) });
      return res.json({ success: true, ...result });
    } catch (error) {
      const input = error instanceof TypeError;
      const unavailable = ['VERIFIED_MERGE_GITHUB_UNAVAILABLE'].includes(error.code);
      return res.status(input ? 400 : unavailable ? 503 : 409).json({
        success: false,
        code: input ? 'VERIFIED_MERGE_INPUT_INVALID' : error.code ?? 'VERIFIED_MERGE_REJECTED',
      });
    }
  });
  return router;
}
