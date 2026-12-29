import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { binding, identityFields } from './managed-coding-exit-identity.js';
import { ACTIVE_CLAIM_SQL, MANAGED_CONFLICT_SQL, MANAGED_DELIVERY_RETRY_LIMIT,
  OPEN_RECOVERY_SQL } from './managed-delivery-recovery.js';
import { relevantRejectionSql, currentRunDeferredSql, hasAuthorizedRunBudget } from './managed-delivery-run-budget.js';

const scoped = currentRunDeferredSql('e','t',"t.payload->>'current_run_id'");

const evidence = `
  SELECT t.id,t.status,t.task_type,t.executor_kind,t.claimed_by,t.claimed_at::text,
    jsonb_build_object('current_run_id',t.payload->'current_run_id','branch',t.payload->'branch',
      'base_repo',t.payload->'base_repo') AS payload, r.context->'coding_launch' AS coding_launch,
    t.payload @> '{"director_request":true}'
      AND t.result#>>'{coding_pathway_selection,actor}'=t.claimed_by
      AND (t.pr_url IS NULL OR t.pr_url=t.result#>>'{ship_candidate,pr_url}')
      AND (t.result#>>'{ship_candidate,branch}' IS NULL OR t.result#>>'{ship_candidate,branch}'=t.payload->>'branch')
      AND t.result->'ship_candidate' @> jsonb_build_object('task_id',t.id,'current_run_id',r.run_id,
      'actor',t.claimed_by,'repo',r.context#>>'{coding_launch,repo}') AS candidate_matches,
    r.status='running' AND r.ended_at IS NULL AS open_run,
    r.result->'managed_coding_exit' AS receipt,
    ${MANAGED_CONFLICT_SQL},
    (SELECT count(*)=1 FROM task_leases l WHERE ${ACTIVE_CLAIM_SQL}) AS lease_valid,
    CASE WHEN NOT EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=t.id) THEN 'absent'
      WHEN EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=t.id AND
        (l.claimer IS DISTINCT FROM t.claimed_by OR l.claimed_at IS DISTINCT FROM t.claimed_at)) THEN 'conflict'
      WHEN (SELECT count(*)=1 FROM task_leases l WHERE ${ACTIVE_CLAIM_SQL}) THEN 'active'
      WHEN EXISTS (SELECT 1 FROM task_leases l WHERE l.task_id=t.id AND l.released_at IS NOT NULL) THEN 'released'
      ELSE 'expired' END AS lease_status, events.*
  FROM tasks t LEFT JOIN task_runs r ON r.task_id=t.id AND r.run_id=t.payload->>'current_run_id'
  CROSS JOIN LATERAL (
    SELECT count(*) FILTER (WHERE event_type='managed_delivery_deferred')::int AS deferred_count,
      count(*) FILTER (WHERE event_type='managed_delivery_deferred' AND (${scoped}))::int AS scoped_deferred_count,
      bool_or(event_type='managed_delivery_rejected') AS rejected,
      bool_or(${relevantRejectionSql('e','t')}) AS scoped_rejected,
      (array_agg(payload->>'code' ORDER BY event_type='managed_delivery_rejected' DESC, created_at DESC)
        FILTER (WHERE event_type IN ('managed_delivery_deferred','managed_delivery_rejected')))[1] AS reason,
      (array_agg(payload->>'code' ORDER BY event_type='managed_delivery_rejected' DESC, created_at DESC)
        FILTER (WHERE ${relevantRejectionSql('e','t')} OR (event_type='managed_delivery_deferred' AND (${scoped}))))[1] AS scoped_reason,
      bool_or(${OPEN_RECOVERY_SQL}) AS pending_attempt
    FROM task_events e WHERE task_id=t.id AND event_type IN
      ('managed_delivery_deferred','managed_delivery_rejected','managed_delivery_recovery_attempt')
  ) events
  WHERE t.id=ANY($1::uuid[]) AND t.status='in_progress' AND t.task_type='codex_dev'
    AND t.executor_kind='external-worker'`;

async function observe(pool, row, inspect) {
  const identity = binding(row, { allowCandidate: true });
  if (!identity) return null;
  const matches = receipt => identityFields.every(key => receipt?.[key] === identity[key]);
  const saved = row.receipt;
  if (saved != null) {
    const legacy = !Object.hasOwn(saved, 'schema_version') && !Object.hasOwn(saved, 'status');
    if ((legacy || (saved.schema_version === 'fleet-coding-inspect/v1' && saved.status === 'exited'))
      && matches(saved) && saved.claimed_by === row.claimed_by && saved.claimed_at === row.claimed_at
      && typeof saved.observed_at === 'string' && Date.parse(saved.observed_at) <= Date.now()
      && (saved.signal === null || (typeof saved.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(saved.signal)))
      && saved.retry_safe === false && Number.isInteger(saved.exit_code) && saved.exit_code !== 0) return 'exited';
    return null;
  }
  if (!inspect || !row.open_run) return null;
  const backoff = [75, 150, 300];
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt) {
        await delay(backoff[attempt - 1]);
        if (!await unchanged()) return null;
      }
      const { inspectManagedCodingRun } = await import('../execution-directory/coding-worker.js');
      const live = await inspectManagedCodingRun({ pool, ...identity, statusProbe: true });
      if (live?.schema_version !== 'fleet-coding-inspect/v1' || !matches(live)) return null;
      if (attempt && !await unchanged()) return null;
      return live.status;
    } catch (error) {
      if (error?.message !== 'execution_machine_busy' || attempt >= backoff.length
        || authorityBlocked(row)) return null;
    }
  }

  async function unchanged() {
    const { rows } = await pool.query(evidence, [[row.id]]);
    if (rows.length !== 1) return false;
    if (isDeepStrictEqual(row, rows[0])) return true;
    Object.assign(row, rows[0]);
    return false;
  }
}

function authorityBlocked(row) {
  return row.stopped || row.other_run || row.callback_pending || row.lease_conflict
    || ['expired', 'released', 'conflict'].includes(row.lease_status);
}

function describe(row, processState) {
  const { lease_valid, lease_status } = row;
  const deferred_count=row.run_budget_authorized?row.scoped_deferred_count:row.deferred_count;
  const reason=row.run_budget_authorized?row.scoped_reason:row.reason;
  const execution_authority = { state: authorityBlocked(row) ? 'blocked'
    : processState === 'running' && row.open_run ? 'observed_running' : 'unconfirmed',
    run_id: row.payload?.current_run_id ?? null, claimer: row.claimed_by, claim_epoch: row.claimed_at };

  const retry_exhausted = deferred_count >= MANAGED_DELIVERY_RETRY_LIMIT;
  const result = (state, reason, action) => ({ state, worker_status: processState ?? 'unconfirmed',
    reason, action, deferred_count, lease_valid, lease_status, execution_authority, retry_exhausted });
  if (row.stopped) return result('needs_attention', 'STOP_REQUESTED', '已收到停止或取消请求，禁止接续');
  if (row.other_run) return result('needs_attention', 'OTHER_RUN', '核实原单其他运行是否已退出');
  if (row.lease_conflict || lease_status === 'conflict') return result('needs_attention', 'LEASE_CONFLICT', '核实原认领与冲突租约');
  if (['expired', 'released'].includes(lease_status)) return result('needs_attention', 'LEASE_EXPIRED', '原租约失效，禁止继续');
  if (row.callback_pending) return result('needs_attention', 'CALLBACK_PENDING', '先核对在途回调处理结果');
  if (processState === 'running') return result('working', 'WORKER_RUNNING', '等待原进程退出');
  if (processState !== 'exited') return result('unconfirmed', 'WORKER_UNCONFIRMED', '核实原运行与进程回执');
  if (!row.open_run || !row.receipt) {
    return result('needs_attention', 'RUN_UNCONFIRMED', '核对原运行状态和已记录的退出回执');
  }
  if (!row.candidate_matches) {
    return result('needs_attention', 'CANDIDATE_UNCONFIRMED', '核对原认领、运行和交付候选');
  }
  if (row.run_budget_authorized ? row.scoped_rejected : row.rejected) return result('needs_attention', reason ?? 'DELIVERY_REJECTED',
    '由原负责人核对候选、合并状态及必需检查');
  if (retry_exhausted) return result('needs_attention', reason ?? 'RETRY_LIMIT',
    '验收次数已用尽，核实原单交付证据及授权');
  if (row.pending_attempt) {
    return result('needs_attention', 'RECOVERY_UNCONFIRMED', '查证在途验收结果，禁止重复接续');
  }
  if (!lease_valid && !row.no_lease_resume_authorized) {
    return result('needs_attention', reason ?? 'LEASE_REQUIRED', '缺少有效原租约，禁止接续');
  }
  return result('exited_pending_delivery', reason ?? 'DELIVERY_PENDING', '核对原候选交付证据');
}

export async function attachManagedDelivery(pool, tasks, { inspect = false } = {}) {
  const targets = new Map(tasks.filter(t => t.status === 'in_progress'
    && (!t.task_type || t.task_type === 'codex_dev')
    && (!t.executor_kind || t.executor_kind === 'external-worker')).map(t => [t.id, t]));
  if (!targets.size) return;
  const { rows } = await pool.query(evidence, [[...targets.keys()]]);
  for (const row of rows) {
    const task = targets.get(row.id);
    const processState = await observe(pool, row, inspect);
    if(processState==='exited'&&row.receipt&&row.candidate_matches&&row.open_run
      &&(row.rejected!==row.scoped_rejected||row.deferred_count!==row.scoped_deferred_count||row.lease_status==='absent')) {
      row.run_budget_authorized=await hasAuthorizedRunBudget(pool,row.id,row.payload?.current_run_id);
      if(row.lease_status==='absent'&&row.receipt)row.no_lease_resume_authorized=row.run_budget_authorized;
    }
    task.managed_delivery = describe(row, processState);
  }
}
