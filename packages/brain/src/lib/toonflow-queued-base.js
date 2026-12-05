import { isDeepStrictEqual } from 'node:util';
import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';
import { HAS_ANY_RUN_SQL, reanchorReceiptIfEmptyBranch } from '../orchestrator/preflight/base-sha-reanchor.js';
import { assertDispatchRoutingReceipt, readDispatchRoutingReceipt } from './dispatch-receipt-authority.js';

const { TOONFLOW, matchesToonflowCodingPayload } = managedRepositories;
const REPO = `https://api.github.com/repos/${TOONFLOW.repo}`;
const REPO_ID = 1454083484;
const WAIT = 'toonflow_queued_base_unconfirmed';
const CHANGED = 'toonflow_queued_candidate_changed';
const QUEUE_RECORD_KEYS = new Set(['coding_pathway_selection', 'pilot_continuation']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function isQueuedToonflowCandidate(task) {
  return task?.task_type === 'codex_dev' && task.payload?.work_kind === 'coding_mutation'
    && matchesToonflowCodingPayload(task.payload);
}

async function readQueueEntry(db, candidate, version) {
  const { rows: [task] } = await db.query(`
    SELECT t.*, xmin::text AS queue_version,
      EXISTS (SELECT 1 FROM task_runs run WHERE run.task_id=t.id) AS has_task_run
    FROM tasks t WHERE t.id=$1 AND status='queued' AND claimed_by IS NULL
    ${version === undefined ? '' : 'AND xmin::text=$2 FOR UPDATE NOWAIT'}`,
  version === undefined ? [candidate.id] : [candidate.id, version]);
  if (!task || !isQueuedToonflowCandidate(task) || !isDeepStrictEqual(task.payload, candidate.payload)) return null;
  return task;
}

function hasNoOutput(task) {
  const { payload, result } = task;
  return !task.has_task_run && task.claimed_at == null && task.started_at == null && task.executor_kind == null
    && task.execution_attempts === 0
    && !(Array.isArray(task.status_history) && task.status_history.some(row => row?.from === 'in_progress' || row?.to === 'in_progress'))
    && task.pr_url == null && task.pr_merged_at == null
    && (result == null || (typeof result === 'object' && !Array.isArray(result)
      && Object.keys(result).every(key => QUEUE_RECORD_KEYS.has(key))))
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

function githubReads(fetchFn, token, signal) {
  const authenticated = (url, options = {}) => fetchFn(url, {
    ...options, redirect: 'error', signal, headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`,
    },
  });
  return {
    master: async () => {
      const { readToonflowMaster } = await import('./toonflow-coding-bootstrap.js');
      return readToonflowMaster(authenticated, () => token);
    },
    read: async (path, allowMissing = false) => {
      const response = await authenticated(REPO + path);
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error(WAIT);
      const value = await response.json();
      if (value == null) throw new Error(WAIT);
      return value;
    },
  };
}

async function noPublishedBranch(github, branch) {
  const owner = TOONFLOW.repo.split('/')[0];
  const query = new URLSearchParams({ state: 'all', head: `${owner}:${branch}`, per_page: '1' });
  const [ref, pullRequests] = await Promise.all([
    github.read(`/git/ref/heads/${encodeURIComponent(branch)}`, true),
    github.read(`/pulls?${query}`),
  ]);
  return ref === null && Array.isArray(pullRequests) && pullRequests.length === 0;
}

export async function prepareQueuedToonflowCandidate(pool, candidate, {
  fetchFn = globalThis.fetch, resolveToken = async () => (await import('../github-credentials.js')).resolveGitHubToken(),
} = {}) {
  const task = await readQueueEntry(pool, candidate);
  if (!task) return { reason: CHANGED };
  if (!hasNoOutput(task)) return { payload: task.payload };
  const receipt = await readUnstartedRoute(pool, task);
  if (!receipt) return { reason: CHANGED };
  const { branch, base_sha: previous } = task.payload;
  let github, current;
  try {
    github = githubReads(fetchFn, await resolveToken(), AbortSignal.timeout(4500));
    current = await github.master();
    if (current === previous) return { payload: task.payload };
    const [repo, compare, unpublished] = await Promise.all([
      github.read(''),
      github.read(`/compare/${previous}...${current}?per_page=1`),
      noPublishedBranch(github, branch),
    ]);
    if (repo.id !== REPO_ID || repo.full_name !== TOONFLOW.repo || repo.default_branch !== TOONFLOW.branch
      || compare.status !== 'ahead' || compare.behind_by !== 0 || !Number.isSafeInteger(compare.ahead_by) || compare.ahead_by < 1
      || compare.base_commit?.sha !== previous || compare.merge_base_commit?.sha !== previous
      || !unpublished) return { reason: WAIT };
  } catch {
    return { reason: WAIT };
  }

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    const locked = await readQueueEntry(client, candidate, task.queue_version);
    if (!locked || !hasNoOutput(locked)) return { reason: CHANGED };
    const freshReceipt = await readUnstartedRoute(client, locked);
    if (!freshReceipt || freshReceipt.id !== receipt.id || freshReceipt.anchor_generation !== receipt.anchor_generation) {
      return { reason: CHANGED };
    }

    // Keep this final external read within the same short budget and only then append the successor.
    let lastMaster, unpublished;
    try {
      [lastMaster, unpublished] = await Promise.all([github.master(), noPublishedBranch(github, branch)]);
    } catch {
      return { reason: WAIT };
    }
    if (lastMaster !== current || !unpublished) return { reason: WAIT };
    const successor = await reanchorReceiptIfEmptyBranch(client, {
      task: locked, receipt: freshReceipt, verifiedToonflowMaster: { previous, current },
    });
    if (!successor) return { reason: CHANGED };
    await client.query('COMMIT');
    committed = true;
    return { payload: { ...locked.payload, routing_receipt_id: successor.id, base_sha: successor.base_sha } };
  } catch (error) {
    if (['55P03', '23505', 'receipt_superseded', 'needs_rebase'].includes(error.code)) return { reason: CHANGED };
    if (error.code === 'map_thrash') return { reason: error.code };
    throw error;
  } finally {
    try { if (!committed) await client.query('ROLLBACK'); }
    finally { client.release(); }
  }
}
