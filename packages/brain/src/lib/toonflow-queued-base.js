import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { HAS_ANY_RUN_SQL, reanchorReceiptIfEmptyBranch } from '../orchestrator/preflight/base-sha-reanchor.js';
import { withManagedCodingAuthority } from '../execution-directory/coding-worker.js';
import { isCanonicalTaskBranch } from '../orchestrator/workspace-spec.js';
import { assertMutationMapScopeResolvable } from '../work-routing-store.js';
import { readHealth } from './map-read-service.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const WORKSPACE = { repo: managedRepositories.WORKSPACE_REPO, registry: 'zenithjoy-workspace', branch: 'main', id: 1149378826,
  wait: 'workspace_queued_base_unconfirmed', changed: 'workspace_queued_candidate_changed' };
const TOONFLOW_QUEUE = { ...TOONFLOW, id: 1454083484, wait: 'toonflow_queued_base_unconfirmed', changed: 'toonflow_queued_candidate_changed' };
const SHA = /^[a-f0-9]{40}$/;
const QUEUE_RECORD_KEYS = new Set(['coding_pathway_selection', 'pilot_continuation']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function isQueuedToonflowCandidate(task) {
  return task?.task_type === 'codex_dev' && task.payload?.work_kind === 'coding_mutation'
    && matchesToonflowCodingPayload(task.payload);
}

export function isQueuedWorkspaceCandidate(task) {
  const binding = task?.payload;
  return task?.task_type === 'codex_dev' && binding?.work_kind === 'coding_mutation'
    && binding.repo === WORKSPACE.registry && binding.base_repo === WORKSPACE.repo
    && (binding.base_ref == null || binding.base_ref === 'refs/heads/main')
    && SHA.test(binding.base_sha ?? '') && isCanonicalTaskBranch(binding.branch);
}

async function readQueueEntry(db, candidate, matches, version) {
  const { rows: [task] } = await db.query(`
    SELECT t.*, xmin::text AS queue_version,
      EXISTS (SELECT 1 FROM task_runs run WHERE run.task_id=t.id) AS has_task_run
    FROM tasks t WHERE t.id=$1 AND status='queued' AND claimed_by IS NULL
    ${version === undefined ? '' : 'AND xmin::text=$2 FOR UPDATE NOWAIT'}`,
  version === undefined ? [candidate.id] : [candidate.id, version]);
  if (!task || !matches(task) || !isDeepStrictEqual(task.payload, candidate.payload)) return null;
  return task;
}

function hasNoOutput(task, workspace) {
  const { payload, result } = task;
  return !task.has_task_run && task.claimed_at == null && task.started_at == null && task.executor_kind == null
    && task.execution_attempts === 0
    && !(Array.isArray(task.status_history) && task.status_history.some(row => row?.from === 'in_progress' || row?.to === 'in_progress'))
    && task.pr_url == null && task.pr_merged_at == null
    && (result == null || (typeof result === 'object' && !Array.isArray(result)
      && Object.keys(result).every(key => QUEUE_RECORD_KEYS.has(key) || (workspace && key === 'workspace_trial_preflight'))))
    && ![payload.current_run_id, payload.run_id, payload.run_status, payload.run_triggered_at, payload.last_run_result]
      .some(value => value != null)
    && ![true, 'true'].includes(payload.headed_manual) && ![true, 'true'].includes(payload.parallel_worker)
    && !['common_runner', 'headed_takeover', 'commander_protocol'].some(key => Object.hasOwn(payload, key))
    && payload.map_recovery !== true;
}

async function readUnstartedRoute(db, task) {
  if (!UUID.test(task.payload.routing_receipt_id ?? '')) return null;
  const receipt = await readDispatchRoutingReceipt(db, task, { latest: true });
  try {
    assertDispatchRoutingReceipt(task, receipt, { hasV2Run: receipt?.has_v2_run === true });
  } catch (error) {
    if (error.message === 'route_violation') return null;
    throw error;
  }
  const { rows: [history] } = await db.query(HAS_ANY_RUN_SQL, [task.id]);
  return receipt.has_v2_run || history?.has_any_run !== false ? null : receipt;
}

function githubReads(fetchFn, token, signal, product) {
  const authenticated = (url, options = {}) => fetchFn(url, {
    ...options, redirect: 'error', signal, headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    },
  });
  const read = async (path, allowMissing = false) => {
    const response = await authenticated(`https://api.github.com/repos/${product.repo}` + path);
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new Error(product.wait);
    const value = await response.json();
    if (value == null) throw new Error(product.wait);
    return value;
  };
  return {
    read,
    async branchHead() {
      if (product === TOONFLOW_QUEUE) {
        const { readToonflowMaster } = await import('./toonflow-coding-bootstrap.js');
        return readToonflowMaster(authenticated, () => token);
      }
      const ref = `refs/heads/${product.branch}`;
      const data = await read(`/git/ref/heads/${product.branch}`);
      if (data?.ref !== ref || data.object?.type !== 'commit' || !SHA.test(data.object?.sha ?? '')) throw Error(product.wait);
      return data.object.sha;
    },
  };
}

async function noPublishedBranch(github, branch, product) {
  const owner = product.repo.split('/')[0];
  const query = new URLSearchParams({ state: 'all', head: `${owner}:${branch}`, per_page: '1' });
  const [ref, pullRequests] = await Promise.all([
    github.read(`/git/ref/heads/${encodeURIComponent(branch)}`, true),
    github.read(`/pulls?${query}`),
  ]);
  return ref === null && Array.isArray(pullRequests) && pullRequests.length === 0;
}

async function prepareQueuedCandidate(pool, candidate, product, {
  allowReanchor = true, checkAuthority = (db, task) => withManagedCodingAuthority({ pool: db, task, branch: task.payload.branch }, async () => {}),
  readMap = readHealth, resolveScope = assertMutationMapScopeResolvable,
  fetchFn = globalThis.fetch, resolveToken = async () => (await import('../github-credentials.js')).resolveGitHubToken(),
} = {}) {
  const workspace = product === WORKSPACE;
  const matches = workspace ? isQueuedWorkspaceCandidate : isQueuedToonflowCandidate;
  const changed = () => ({ reason: product.changed });
  const wait = () => ({ reason: product.wait });
  const task = await readQueueEntry(pool, candidate, matches);
  if (!task) return changed();
  if (!hasNoOutput(task, workspace)) return { payload: task.payload };
  const receipt = await readUnstartedRoute(pool, task);
  if (!receipt || (workspace && (receipt.evidence?.base_sha !== task.payload.base_sha
    || receipt.evidence?.branch !== task.payload.branch || (receipt.evidence?.base_ref != null && receipt.evidence.base_ref !== 'refs/heads/main')
    || !isDeepStrictEqual(receipt.map_scope, task.payload.map_scope)))) return changed();
  const { branch, base_sha: previous } = task.payload;
  let github, current;
  try {
    if (workspace) await checkAuthority(pool, task);
    github = githubReads(fetchFn, await resolveToken(), AbortSignal.timeout(4500), product);
    current = await github.branchHead();
    if (current === previous) return { payload: task.payload };
    if (!allowReanchor) return wait();
    const [repo, compare, unpublished] = await Promise.all([
      github.read(''),
      github.read(`/compare/${previous}...${current}?per_page=1`),
      noPublishedBranch(github, branch, product),
    ]);
    if (repo.id !== product.id || repo.full_name !== product.repo || repo.default_branch !== product.branch
      || compare.status !== 'ahead' || compare.behind_by !== 0 || !Number.isSafeInteger(compare.ahead_by) || compare.ahead_by < 1
      || compare.base_commit?.sha !== previous || compare.merge_base_commit?.sha !== previous
      || !unpublished) return wait();
  } catch {
    return wait();
  }

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    const locked = await readQueueEntry(client, candidate, matches, task.queue_version);
    if (!locked || !hasNoOutput(locked, workspace)) return changed();
    const freshReceipt = await readUnstartedRoute(client, locked);
    if (!freshReceipt || freshReceipt.id !== receipt.id || freshReceipt.anchor_generation !== receipt.anchor_generation) {
      return changed();
    }

    let map;
    if (workspace) {
      try {
        await resolveScope(client, freshReceipt);
        map = await readMap(client, { scopeKey: WORKSPACE.registry, now: new Date() });
      } catch { return wait(); }
      if (map?.overall !== 'healthy' || map.freshness?.repos?.[WORKSPACE.registry]?.source_revision !== current) return wait();
    }
    // Keep this final external read within the same short budget and only then append the successor.
    let lastHead, unpublished;
    try {
      [lastHead, unpublished] = await Promise.all([github.branchHead(), noPublishedBranch(github, branch, product)]);
    } catch {
      return wait();
    }
    if (lastHead !== current || !unpublished) return wait();
    const successor = await reanchorReceiptIfEmptyBranch(client, {
      task: locked, receipt: freshReceipt, map,
      ...(workspace ? { verifiedWorkspaceMain: { previous, current } } : { verifiedToonflowMaster: { previous, current } }),
    });
    if (!successor) return changed();
    await client.query('COMMIT');
    committed = true;
    return { payload: { ...locked.payload, routing_receipt_id: successor.id, base_sha: successor.base_sha } };
  } catch (error) {
    if (['55P03', '23505', 'receipt_superseded', 'needs_rebase'].includes(error.code)) return changed();
    if (error.code === 'map_thrash') return { reason: error.code };
    throw error;
  } finally {
    try { if (!committed) await client.query('ROLLBACK'); }
    finally { client.release(); }
  }
}

export const prepareQueuedToonflowCandidate = (pool, candidate, options) => prepareQueuedCandidate(pool, candidate, TOONFLOW_QUEUE, options);
export const prepareQueuedWorkspaceCandidate = (pool, candidate, options) => prepareQueuedCandidate(pool, candidate, WORKSPACE, options);
