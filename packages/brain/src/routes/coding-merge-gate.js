import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { codingPathwayCandidateVerification, TOONFLOW_QA_SEAL } from '../lib/coding-pathway-completion.js';
import { readIndependentE2E } from '../lib/poteto-independent-e2e.js';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { CODING_MUTATION_TASK_TYPES } from '../lib/task-type-registry.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { reconcileVerifiedMerge } from '../lib/verified-merge-reconciliation.js';
import { readManagedCiFailure } from '../lib/managed-ci-failure-observation.js';
import { recoverManagedCiRun } from '../lib/managed-ci-recovery.js';
import { brainLaunchHandler } from '../lib/brain-launch-handler.js';
import { assertExternalExecutionAllowed } from '../runtime-safety.js';
import { verifyGitHubCandidate } from '../lib/managed-github-candidate.js';

// 与当前统一开发 Skill 的已核验上游锁定版本一起更新。
const POTETO_UPSTREAM_REVISION = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const { TOONFLOW, codingBaseBranch, matchesToonflowCodingPayload } = managedRepositories;
const WORKSPACE_REPO = 'perfectuser21/zenithjoy-workspace';
const SHA = /^[a-f0-9]{40}$/;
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

function mergeIdentity(query) {
  const { repo, pr, head } = query;
  if (typeof repo !== 'string' || !codingBaseBranch(repo)
    || typeof pr !== 'string' || !/^[1-9][0-9]{0,8}$/.test(pr)
    || typeof head !== 'string' || !SHA.test(head)) return null;
  return { repo, pr: Number(pr), head, url: `https://github.com/${repo}/pull/${pr}` };
}

function verifyCandidate(task, identity) {
  if (task?.status !== 'in_progress'
    || (!CODING_MUTATION_TASK_TYPES.includes(task.task_type) && task.payload?.work_kind !== 'coding_mutation')) return null;
  const { ship_candidate: candidate } = task.result ?? {};
  if (candidate?.schema_version !== 1 || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || candidate.repo !== identity.repo || candidate.pr_number !== identity.pr
    || candidate.pr_url !== identity.url || candidate.head_sha !== identity.head) return null;
  const proof = codingPathwayCandidateVerification(task);
  if (proof?.source_revision !== POTETO_UPSTREAM_REVISION) return null;
  return { verdict: 'pass', task_id: task.id, repo: identity.repo, pr: identity.pr, head: identity.head,
    playbook: proof.playbook, source_revision: proof.source_revision,
    ...(proof.verdict === 'recorded' ? { stage: proof.stage, pending_criteria: proof.pending_criteria } : {}),
  };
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
        'SELECT id, status, claimed_by, task_type, payload, result FROM tasks WHERE id = $1', [taskId],
      );
      if (!task) return res.status(404).json({ code: 'CODING_MERGE_TASK_MISSING' });
      const receipt = verifyCandidate(task, identity);
      const proof = receipt && readIndependentE2E(task, { ...identity, base }, independentPublicKey, receipt.pending_criteria);
      if (!proof || !await verifyGitHubCandidate(identity, base)) {
        return res.status(409).json({ code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
      }
      return res.json({ task_id: task.id, repo: identity.repo, pr: identity.pr, head, base,
        verdict: proof.verdict, qa_run_id: proof.qa_run_id });
    } catch {
      return res.status(503).json({ code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
}

export function createCodingMergeGateRouter({ pool, independentPublicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY,
  dispatchQa = dispatchCodingQa, reconcileMerge = reconcileVerifiedMerge, observeCiFailure = readManagedCiFailure,
  recoverCi = recoverManagedCiRun, ensureRecoveryAllowed = assertExternalExecutionAllowed }) {
  const router = Router();
  const candidate = (independent, action) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = mergeIdentity(req.query);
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
      const { rows } = await pool.query(
        `SELECT id, status, claimed_by, task_type, payload, result
         FROM tasks
         WHERE status = 'in_progress' AND (
           result #>> '{ship_candidate,pr_url}' = $1
           OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,head_sha}' = $3)
           ${verifyBase ? "OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,pr_number}' = $4)" : ''}
         )
         LIMIT 2`,
        [identity.url, identity.repo, identity.head, ...(verifyBase ? [String(identity.pr)] : [])],
      );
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
      const receipt = verifyCandidate(rows[0], identity);
      if (!receipt) return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_CANDIDATE_UNVERIFIED' });
      const payload = rows[0].payload;
      const verifyGitHub = verifyBase || (action === 'start' && taskId !== undefined) || (toonflow && action !== 'inspect');
      if ((toonflow && (rows[0].task_type !== 'codex_dev'
          || !matchesToonflowCodingPayload(payload) || payload.base_sha !== base))
        || (verifyGitHub && !await verifyGitHubCandidate(identity, base, toonflow ? payload.branch : undefined))) {
        return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH' });
      }
      if (action) {
        const task = rows[0];
        const worker = await dispatchQa({ pool, task, candidate: { ...identity, base, retry }, action });
        if (action === 'inspect' && worker.status === 'exited' && worker.exit_code !== 0
          && !readIndependentE2E(task, { ...identity, base }, independentPublicKey, receipt.pending_criteria)) {
          const failure = {
            code: worker.exit_code === 78 ? 'CODING_MERGE_INDEPENDENT_CASE_MISSING' : 'CODING_MERGE_INDEPENDENT_RUN_FAILED',
            pr: identity.pr, head: identity.head, base, run_id: worker.run_id, exit_code: worker.exit_code, retry: retry ?? null,
          };
          await pool.query(
            `UPDATE tasks SET result = jsonb_set(result, '{coding_pathway_qa_failure}', $2::jsonb), updated_at = NOW()
             WHERE id = $1 AND status = 'in_progress' AND payload IS NOT DISTINCT FROM $3::jsonb
               AND claimed_by IS NOT DISTINCT FROM $4 AND result = $5::jsonb
               AND result->'coding_pathway_qa_failure' IS DISTINCT FROM $2::jsonb
               AND (result #>> '{coding_pathway_qa_failure,head}' IS DISTINCT FROM $6
                 OR result #>> '{coding_pathway_qa_failure,base}' IS DISTINCT FROM $7
                 OR COALESCE(CASE WHEN result #>> '{coding_pathway_qa_failure,retry}' ~ '^[1-9][0-9]{0,19}$'
                   THEN (result #>> '{coding_pathway_qa_failure,retry}')::numeric END, 0) <= $8::numeric)`,
            [task.id, failure, task.payload, task.claimed_by ?? null, task.result, identity.head, base, retry ?? '0'],
          );
        }
        return res.status(action === 'start' ? 202 : 200).json({ run_id: worker.run_id,
          status: worker.status, ...(worker.status === 'exited' ? { exit_code: worker.exit_code } : {}) });
      }
      if (independent) {
        const task = rows[0];
        const writing = req.method === 'POST';
        const independent_e2e = req.body?.independent_e2e;
        const source = writing ? { ...task, result: { ...task.result, independent_e2e } } : task;
        const proof = readIndependentE2E(source, { ...identity, base }, independentPublicKey, receipt.pending_criteria);
        if (!proof) return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
        if (writing) {
          const seal = toonflow ? {
            [TOONFLOW_QA_SEAL]: { task_id: task.id, repo: identity.repo, pr_url: identity.url, base, head: identity.head,
              run_id: task.payload.current_run_id, signature: independent_e2e.signature },
          } : null;
          if (toonflow && !UUID.test(task.payload.current_run_id ?? '')) {
            return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_UNVERIFIED' });
          }
          const { rows: updated } = await pool.query(
            `UPDATE tasks SET result = jsonb_set(result - 'coding_pathway_qa_failure', '{independent_e2e}', $4::jsonb)
               ${toonflow ? '|| $6::jsonb' : ''}, updated_at = NOW()
             WHERE id = $1 AND status = 'in_progress' AND payload IS NOT DISTINCT FROM $2::jsonb
               AND result = $3::jsonb AND claimed_by IS NOT DISTINCT FROM $5
             RETURNING result->'independent_e2e' AS independent_e2e`,
            [task.id, task.payload, task.result, independent_e2e, task.claimed_by ?? null, ...(toonflow ? [seal] : [])],
          );
          const saved = updated[0]?.independent_e2e;
          if (saved?.body !== independent_e2e.body || saved?.signature !== independent_e2e.signature) {
            return res.status(409).json({ verdict: 'blocked', code: 'CODING_MERGE_INDEPENDENT_WRITE_UNCONFIRMED' });
          }
        }
        return res.json({ ...receipt, independent: proof });
      }
      return res.json(verifyBase ? { ...receipt, base } : receipt);
    } catch {
      return res.status(503).json({ verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
  const limiter = rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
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
