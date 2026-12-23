import {readCandidateF1Impact} from '../f1-authority-source/candidate-impact.js';
import { readF1AuthorityForTask, readF1Registry, registerF1AuthoritySource } from '../f1-authority-source/source.js';
import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { TOONFLOW_QA_SEAL, REGISTERED_QA_SEAL } from '../lib/coding-pathway-completion.js';
import { QA_STAGE_SEAL, canRefreshIndependentE2E, readIndependentE2E, readSignedIndependentBody } from '../lib/poteto-independent-e2e.js';
import { hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { readAuthorRejection } from '../lib/registered-qa-author.js';
import { recordCodingQaFailure } from '../lib/coding-qa-failure.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { reconcileVerifiedMerge } from '../lib/verified-merge-reconciliation.js';
import { saveToonflowPostMerge } from '../lib/toonflow-post-merge.js';
import { saveWorkspacePostMerge } from '../lib/workspace-protected-delivery.js';
import { readManagedCiFailure } from '../lib/managed-ci-failure-observation.js';
import { recoverManagedCiRun } from '../lib/managed-ci-recovery.js';
import { brainLaunchHandler } from '../lib/brain-launch-handler.js';
import { createToonflowRecoveryRouter } from './toonflow-recovery.js';
import { assertExternalExecutionAllowed } from '../runtime-safety.js';
import { findCodingMergeCandidates, verifyCodingMergeCandidate, verifyGitHubCandidate, verifyHeadedQaCandidate, verifyRegisteredHeadedCandidate, verifyRegisteredWorkerCandidate } from '../lib/managed-github-candidate.js';

const { TOONFLOW, codingBaseBranch, matchesToonflowCodingPayload } = managedRepositories;
const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';
const SHA = /^[a-f0-9]{40}$/;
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
    && seal.signature === task.result.independent_e2e?.signature && seal.head === identity.head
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
export function workspaceWatchdogReceipt({ pool, independentPublicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY }) {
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
      const proof = receipt && readIndependentE2E(task, { ...identity, base }, independentPublicKey, receipt.pending_criteria);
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
export function createCodingMergeGateRouter({ pool, independentPublicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY,
  f1SourceOptions = {}, transaction = withTaskTransaction, readCandidateImpact = readCandidateF1Impact,
  verifyPull = verifyGitHubCandidate,
  dispatchQa = dispatchCodingQa, reconcileMerge = reconcileVerifiedMerge, observeCiFailure = readManagedCiFailure,
  recoverCi = recoverManagedCiRun, ensureRecoveryAllowed = assertExternalExecutionAllowed }) {
  const router = Router();
  router.use('/toonflow-recovery', createToonflowRecoveryRouter({ pool, publicKey: independentPublicKey }));
  const candidate = (independent, action) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = mergeIdentity(req.query, req.query.base !== undefined && (!independent || hasRegisteredGrants(req.query.repo)));
    const registeredRepo = identity && !codingBaseBranch(identity.repo);
    const { base, retry } = req.query;
    const toonflow = identity?.repo === TOONFLOW.repo;
    const verifyBase = !independent && (base !== undefined || toonflow);
    const taskId = independent && (action || req.method !== 'POST') ? req.query.task_id : undefined;
    if (!identity || ((independent || verifyBase) && (typeof base !== 'string' || !SHA.test(base)))
      || (taskId !== undefined && (typeof taskId !== 'string' || !UUID.test(taskId)))
      || (retry !== undefined && (!action || typeof retry !== 'string' || !/^[1-9][0-9]{0,19}$/.test(retry)))) {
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
      const envelope = req.method === 'POST' ? req.body?.independent_e2e : rows[0].result?.independent_e2e;
      const isDirect = value => readSignedIndependentBody(value, independentPublicKey)?.schema_version === 'poteto-direct-cli-e2e/v1';
      const direct = independent && !action && isDirect(envelope);
      const stored = rows[0].result?.independent_e2e;
      const replacing = independent && !action && req.method === 'POST' && stored
        && !isDeepStrictEqual(envelope, stored) && (direct || isDirect(stored));
      const verifyGitHub = direct || verifyBase || (action === 'start' && taskId !== undefined) || (toonflow && action !== 'inspect');
      const registeredWorker = registeredRepo && rows[0].task_type === 'codex_dev';
      if ((registeredRepo && independent && !registeredWorker)
        || (toonflow && (rows[0].task_type !== 'codex_dev'
          || !matchesToonflowCodingPayload(payload) || payload.base_sha !== base))
        || (registeredWorker && !await verifyRegisteredWorkerCandidate(pool, rows[0], identity, base))
        || (registeredRepo && !registeredWorker && !await verifyRegisteredHeadedCandidate(pool, rows[0], identity, base))
        || (!registeredRepo && verifyGitHub && !await verifyPull(identity, base, (direct || toonflow) ? payload.branch : undefined))) {
        return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH' });
      }
      const decide = async (db, task, authority) => {
        if (replacing && (!direct || !canRefreshIndependentE2E(task, { ...identity, base }, independentPublicKey, authority))) {
          return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
        }
        if (action === 'authority') return reply(200, { ...receipt, base, authority });
        if (action) return { dispatch: { task, authority, candidate: {
          ...identity, base, retry, ...(authority && { authority_digest: authority.digest }),
        } } };
        if (independent || authority) {
          const writing = req.method === 'POST';
          const independent_e2e = req.body?.independent_e2e;
          const source = writing ? { ...task, result: { ...task.result, independent_e2e } } : task;
          const proof = readIndependentE2E(source, { ...identity, base }, independentPublicKey, receipt.pending_criteria, authority);
          if (!proof) {
            const failedRun = req.query.failed_qa_run_id;
            const rejection = !writing && taskId && typeof failedRun === 'string' && UUID.test(failedRun)
              ? await readAuthorRejection(db, task, base, failedRun) : null;
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED',
              ...(authority && { f1_required: true, candidate: { ...receipt, base } }), ...(rejection && { author_rejection: rejection }) });
          }
          const approval = proof.stage_approval_sha256;
          const approvedCriteria = proof.stage_approval_pending_criteria;
          const priorStage = task.result?.[QA_STAGE_SEAL];
          const scoped = requiresWorkspaceStage(task, identity, receipt.pending_criteria, proof);
          if ((scoped && !await verifyWorkspaceStage(db, task, identity, base, receipt.pending_criteria, proof))
            || (!writing && approval && !matchesStageSeal(task, identity, base, proof))) {
            return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
          }
          if (writing) {
            const sealed = toonflow || registeredWorker;
            if ((approval && !scoped && identity.repo !== 'perfectuser21/cecelia')
              || (priorStage?.head === identity.head && priorStage.base === base
                && (priorStage.approval_sha256 !== approval || !isDeepStrictEqual(priorStage.approved_criteria, approvedCriteria)))) {
              return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
            }
            const seal = {
              ...(sealed && {
                [toonflow ? TOONFLOW_QA_SEAL : REGISTERED_QA_SEAL]: { task_id: task.id, repo: identity.repo, pr_url: identity.url, base, head: identity.head,
                  run_id: task.payload.current_run_id, signature: independent_e2e.signature },
              }),
              ...(approval && { [QA_STAGE_SEAL]: {
                task_id: task.id, repo: identity.repo, pr_url: identity.url, pr: identity.pr, base, head: identity.head,
                approval_sha256: approval, approved_criteria:approvedCriteria, signature: independent_e2e.signature,
              } }),
            };
            const writeSeal = sealed || Boolean(approval);
            if (sealed && !UUID.test(task.payload.current_run_id ?? '')) {
              return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
            }
            const { rows: updated } = await db.query(
              `UPDATE tasks SET result = jsonb_set(result${direct ? '' : " - 'coding_pathway_qa_failure'"}${priorStage ? " - 'qa_stage_seal'" : ''}, '{independent_e2e}', $4::jsonb)
                 ${writeSeal ? '|| $6::jsonb' : ''}, updated_at = NOW()
               WHERE id = $1 AND status = 'in_progress' AND payload IS NOT DISTINCT FROM $2::jsonb
                 AND result = $3::jsonb AND claimed_by IS NOT DISTINCT FROM $5
               RETURNING result->'independent_e2e' AS independent_e2e`,
              [task.id, task.payload, task.result, independent_e2e, task.claimed_by ?? null, ...(writeSeal ? [seal] : [])],
            );
            const saved = updated[0]?.independent_e2e;
            if (saved?.body !== independent_e2e.body || saved?.signature !== independent_e2e.signature) {
              return reply(409, { verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_WRITE_UNCONFIRMED' });
            }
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
      if (decision.dispatch) {
        const { task, candidate, authority } = decision.dispatch;
        const worker = await dispatchQa({ pool, task, candidate, action });
        if (action === 'inspect' && worker.status === 'exited' && worker.exit_code !== 0
          && !readIndependentE2E(task, { ...identity, base }, independentPublicKey, receipt.pending_criteria, authority)) {
          await recordCodingQaFailure(pool, task, candidate, worker);
        }
        return res.status(action === 'start' ? 202 : 200).json({ run_id: worker.run_id,
          status: worker.status, ...(worker.status === 'exited' ? { exit_code: worker.exit_code } : {}) });
      }
      return res.status(decision.status).json(decision.body);
    } catch (error) {
      if (error.code?.startsWith('F1_')) return res.status(error.status ?? 409).json({ verdict: 'blocked', code: error.code });
      return res.status(503).json({ verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
  const limiter = rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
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
  router.post('/candidate/independent', limiter, internalAuthOrLoopback, candidate(true));
  router.post('/candidate/independent/start', limiter, toonflowCandidateAuth('POST', '/candidate/independent/start'), candidate(true, 'start'));
  router.get('/candidate/independent/inspect', limiter, toonflowCandidateAuth('GET', '/candidate/independent/inspect'), candidate(true, 'inspect'));
  router.post('/recover-ci', limiter, internalAuthOrLoopback, brainLaunchHandler(() => undefined, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      ensureRecoveryAllowed();
      const observed = await observeCiFailure(req.body);
      const { status, run_id, repo, pr, head } = await recoverCi({ pool, observed });
      return res.status(202).json({ status, run_id, repo, pr, head });
    } catch (error) {
      const code = error.code ?? '';
      if (code === 'MANAGED_CI_FAILURE_INVALID') return res.status(400).json({ code });
      if (['MANAGED_CI_FAILURE_UNVERIFIED', 'MANAGED_CI_RECOVERY_INELIGIBLE', 'MANAGED_CI_RECOVERY_ALREADY_RESERVED',
        'MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED'].includes(code)) return res.status(409).json({ code });
      return res.status(503).json({ code: 'MANAGED_CI_RECOVERY_UNAVAILABLE' });
    }
  }));
  router.post('/candidate/independent/post-merge', limiter, internalAuthOrLoopback, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await saveToonflowPostMerge({ pool, taskId: req.body?.task_id,
        envelope: req.body?.post_merge, publicKey: independentPublicKey });
      return result ? res.json({ verdict: 'pass', task_id: req.body.task_id, ...result })
        : res.status(409).json({ code: 'TOONFLOW_POST_MERGE_UNVERIFIED' });
    } catch (error) {
      return error instanceof TypeError ? res.status(400).json({ code: 'TOONFLOW_POST_MERGE_INPUT_INVALID' })
        : res.status(503).json({ code: 'TOONFLOW_POST_MERGE_UNAVAILABLE' });
    }
  });
  router.post('/candidate/independent/workspace/post-merge', limiter, internalAuthOrLoopback, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await saveWorkspacePostMerge({ pool, taskId: req.body?.task_id,
        envelope: req.body?.post_merge, publicKey: independentPublicKey });
      return result ? res.json({ verdict: 'pass', task_id: req.body.task_id, ...result })
        : res.status(409).json({ code: 'WORKSPACE_POST_MERGE_UNVERIFIED' });
    } catch (error) {
      return error instanceof TypeError ? res.status(400).json({ code: 'WORKSPACE_POST_MERGE_INPUT_INVALID' })
        : res.status(503).json({ code: 'WORKSPACE_POST_MERGE_UNAVAILABLE' });
    }
  });
  router.post('/reconcile', limiter, internalAuthOrLoopback, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await reconcileMerge({ pool, taskId: req.body?.task_id, publicKey: independentPublicKey });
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
