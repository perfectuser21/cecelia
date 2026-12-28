import { usesShippingEvidence } from './shipping-evidence.js';
import { F1_TASK_REQUIRED_SQL, F1_TASK_ROUTE_VALID_SQL } from '../f1-authority-source/source.js';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { assertRegisteredCodingRoute, hasRegisteredGrants } from '../execution-directory/registered-coding-repository.js';
import { readCanvasDiffPaths } from './canvas-batch-source-diff.js';
import { CANVAS_SOURCE_VERSIONS, canvasSourceFailure } from './canvas-batch-source-policy.js';
import { CANVAS_STORAGE_SCOPE_NAMES, canvasStorageProfile } from './canvas-storage-policy.js';
import {
  TOONFLOW_BOOTSTRAP_CONFIG_PATHS, TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS,
} from './toonflow-coding-bootstrap.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { resolveGitHubToken } from '../github-credentials.js';
import { readShippingCandidate, codingPathwayCandidateVerification } from './coding-pathway-completion.js';
import { pinnedRelease } from './poteto-playbooks.js';
import { CODING_MUTATION_TASK_TYPES } from './task-type-registry.js';
import { assertHeadedQaRoute, headedRepo } from './dispatch-receipt-authority.js';

const { codingBaseBranch } = managedRepositories;
const SHA = /^[a-f0-9]{40}$/;

export async function findCodingMergeCandidates(pool, identity, verifyBase, { lock = false, includeF1 = false } = {}) {
  const { rows } = await pool.query(
    `SELECT id, to_jsonb(tasks)->>'project_id' AS project_id, status, claimed_by, task_type, executor_kind, description, payload, result
       ${includeF1 ? `, ${F1_TASK_REQUIRED_SQL} AS canonical_f1_required,
         ${F1_TASK_ROUTE_VALID_SQL} AS canonical_f1_route_valid` : ''}
     FROM tasks
     WHERE status = 'in_progress' AND (
       result #>> '{ship_candidate,pr_url}' = $1
       OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,head_sha}' = $3)
       ${verifyBase ? "OR (result #>> '{ship_candidate,repo}' = $2 AND result #>> '{ship_candidate,pr_number}' = $4)" : ''}
     )
     LIMIT 2${lock ? ' FOR UPDATE NOWAIT' : ''}`,
    [identity.url, identity.repo, identity.head, ...(verifyBase ? [String(identity.pr)] : [])],
  );
  return rows;
}

export function verifyCodingMergeCandidate(task, identity) {
  if (task?.status !== 'in_progress' || task.payload?.delivery_scope === 'pr_only'
    || (!CODING_MUTATION_TASK_TYPES.includes(task.task_type) && task.payload?.work_kind !== 'coding_mutation')) return null;
  const { ship_candidate: candidate } = task.result ?? {};
  if (candidate?.schema_version !== 1 || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || candidate.repo !== identity.repo || candidate.pr_number !== identity.pr
    || candidate.pr_url !== identity.url || candidate.head_sha !== identity.head) return null;
  const proof = usesShippingEvidence(task.result) ? readShippingCandidate(task) : codingPathwayCandidateVerification(task);
  if (!pinnedRelease(proof?.source_revision)) return null;
  return { verdict: 'pass', task_id: task.id, repo: identity.repo, pr: identity.pr, head: identity.head,
    playbook: proof.playbook, source_revision: proof.source_revision,
    ...(proof.verdict === 'recorded' ? { stage: proof.stage, pending_criteria: proof.pending_criteria } : {}),
  };
}

export async function verifyGitHubCandidate(identity, base, expectedBranch, options={}) {
  const managedBranch = codingBaseBranch(identity.repo);
  if (!managedBranch) return false;
  return verifyPullRefs(identity, base, expectedBranch, managedBranch,options);
}

export async function verifyRegisteredWorkerCandidate(pool, task, identity, base) {
  const {payload, result} = task;
  if (task.task_type !== 'codex_dev' || task.executor_kind !== 'external-worker' || !task.claimed_by
    || result?.ship_candidate?.actor !== task.claimed_by || result.ship_candidate.task_id !== task.id
    || payload?.base_sha !== base || !isCanonicalTaskBranch(payload?.branch)
    || !hasRegisteredGrants(identity.repo)) return false;
  await assertRegisteredCodingRoute(pool,task,identity.repo);
  return verifyPullRefs(identity, base, payload.branch, payload.base_ref.slice(11));
}

export async function verifyRegisteredHeadedCandidate(pool, task, identity, base) {
  const { payload, claimed_by: owner, result } = task;
  if (task.task_type !== 'dev' || task.executor_kind !== 'headed-session' || !owner
    || owner !== result.ship_candidate.actor || result.ship_candidate.task_id !== task.id
    || payload?.base_sha !== base || !isCanonicalTaskBranch(payload.branch)) return false;

  const { rows } = await pool.query(
    `SELECT r.id
       FROM work_routing_receipts r
       JOIN map_scope_repositories m ON m.repo = r.repo
       JOIN tasks t ON t.id = r.task_id
      WHERE t.status = 'in_progress' AND t.executor_kind = 'headed-session'
        AND t.claimed_by = $7 AND t.result = $8::jsonb AND t.payload = $9::jsonb
        AND r.task_id = $1 AND r.id::text = $2
        AND r.work_kind = 'coding_mutation' AND r.pipeline = 'headed_development'
        AND r.canonical_task_type = 'dev' AND r.repo = $3
        AND r.evidence->>'base_sha' = $4 AND r.evidence->>'branch' = $5
        AND m.adapter_config->>'source_repo' = $6
        AND m.repo IN ($6, split_part($6, '/', 2))
      LIMIT 2`,
    [task.id, payload.routing_receipt_id, payload.repo, base, payload.branch, identity.repo, owner, result, payload],
  );
  if (rows.length !== 1) return false;
  return verifyPullRefs(identity, base, payload.branch);
}

export async function verifyHeadedQaCandidate(pool, task, identity, base) {
  if (identity.repo !== headedRepo(task)
    || task.result?.ship_candidate?.actor !== task.claimed_by
    || task.result.ship_candidate.task_id !== task.id) return false;
  await assertHeadedQaRoute(pool, task);
  return verifyGitHubCandidate(identity, base, task.payload.branch);
}

async function verifyPullRefs({ repo, pr, head, url }, base, expectedBranch, managedBranch, options={}) {
  if (!Number.isSafeInteger(pr) || pr <= 0
    || typeof head !== 'string' || !SHA.test(head) || typeof base !== 'string' || !SHA.test(base)) return false;
  const token = await (options.tokenFn??resolveGitHubToken)();
  const signal = options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(10_000)]):AbortSignal.timeout(10_000);
  const read = async target => {
    const response = await (options.fetchFn??globalThis.fetch)(target, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      signal,
    });
    if (!response.ok) throw new Error('GitHub candidate unavailable');
    return response.json();
  };
  const pullUrl = new URL('https://api.github.com');
  pullUrl.pathname = `/repos/${repo}/pulls/${encodeURIComponent(String(pr))}`;
  const pull = await read(pullUrl);
  const baseBranch = managedBranch ?? pull?.base?.repo?.default_branch;
  if (typeof baseBranch !== 'string' || !baseBranch || baseBranch.split('/').some(part => !part || part === '.' || part === '..')) return false;
  const samePull = pull?.number === pr && pull.html_url === url && pull.state === 'open'
    && pull.draft === false && pull.merged === false && pull.head?.repo?.full_name === repo
    && pull.head.sha === head && (!expectedBranch || pull.head.ref === expectedBranch)
    && pull.base?.repo?.full_name === repo && pull.base.repo.default_branch === baseBranch
    && pull.base.ref === baseBranch && SHA.test(pull.base.sha??'')
    && (pull.base.sha === base || (repo==='perfectuser21/cecelia' && baseBranch==='main'));
  if (!samePull) return false;
  const branchUrl = new URL('https://api.github.com');
  branchUrl.pathname = `/repos/${repo}/git/ref/heads/${baseBranch.split('/').map(encodeURIComponent).join('/')}`;
  const branch = await read(branchUrl);
  if(branch?.ref !== `refs/heads/${baseBranch}` || branch.object?.type !== 'commit' || branch.object.sha !== base) return false;
  if(pull.base.sha===base)return true;
  const compareUrl=new URL('https://api.github.com');compareUrl.pathname=`/repos/${repo}/compare/${pull.base.sha}...${base}`;
  const comparison=await read(compareUrl);
  if(comparison?.base_commit?.sha!==pull.base.sha||comparison?.merge_base_commit?.sha!==pull.base.sha||comparison.status!=='ahead')return false;
  const [again,mainAgain]=await Promise.all([read(pullUrl),read(branchUrl)]);
  return JSON.stringify(again)===JSON.stringify(pull)&&mainAgain?.ref===branch.ref
    && mainAgain.object?.type==='commit'&&mainAgain.object.sha===base;
}

const protectedToonflowPaths = new Set([
  ...TOONFLOW_BOOTSTRAP_CONFIG_PATHS,
  ...TOONFLOW_BOOTSTRAP_CONFIG_V2_PATHS,
  ...CANVAS_SOURCE_VERSIONS.flatMap(version => Object.keys(version.policy.blobs)),
  ...CANVAS_STORAGE_SCOPE_NAMES.flatMap(scope => canvasStorageProfile(scope).candidatePaths),
]);

export async function assertToonflowOrdinaryPaths(head, base) {
  const paths = await readCanvasDiffPaths(head, {}, { identity: { repo: managedRepositories.TOONFLOW.repo, revision: base } });
  if (paths.some(path => protectedToonflowPaths.has(path) || path.startsWith('.github/'))) {
    throw canvasSourceFailure('TOONFLOW_CODING_PROTECTED_PATH');
  }
}
