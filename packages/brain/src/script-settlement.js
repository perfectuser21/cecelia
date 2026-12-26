import {finalizeTask} from './lib/task-terminal.js';
import {finishRun,extractWorkflowRunReceipt} from './lib/task-run.js';
import {recordTaskEventSafe} from './lib/task-event-log.js';
import {getBackoffMs} from './lib/retry-policy.js';
import {SCRIPT_LIMITS} from './lib/script-task-spec.js';
import {redactFailureText} from './lib/workflow-failure.js';

export function redactEnvValues(text, env) {
  let out = String(text ?? '');
  const values = Object.values(env ?? {}).filter((v) => typeof v === 'string' && v.length >= 3);
  values.sort((a, b) => b.length - a.length);
  for (const v of values) out = out.split(v).join('***');
  return out;
}

const CHECK_REASONS = new Set([
  '缺角色回执', '来源格式错误', '缺带时区的来源时间', '来源时间超出最近3小时', '来源时间超出最近24小时',
  '角色状态阻断或未知', '旧库绑定停用或失效', '缺回执摘要', '缺回执明细', '角色仍在等待',
  '范围格式错误', '本机范围不符', '独立窗口已过期', '独立窗口范围不符', '独立窗口待核',
  '独立窗口采集时间不符', '独立窗口文件不可信', '独立窗口目录不可信', '独立窗口证据不全',
  '商品归属或审核待核', '角色读取失败',
]);

function validCheckBlockers(blockers) {
  if (!blockers || typeof blockers !== 'object' || Array.isArray(blockers)) return false;
  const entries = Object.entries(blockers);
  return entries.length > 0 && entries.every(([role, reasons]) =>
    ['market', 'production', 'operations', 'review'].includes(role)
    && Array.isArray(reasons) && reasons.length > 0 && reasons.every(reason => CHECK_REASONS.has(reason)));
}

function blockedCommerceCheck(row, parsed) {
  const { payload } = row;
  if (row.task_type !== 'script_run' || row.executor_kind !== 'script' || row.trigger_source !== 'recurring'
    || !row.recurring_task_id || row.recurring_task_id !== payload?.recurring_task_id
    || typeof payload.recurring_slot !== 'string' || !payload.recurring_slot || payload.work_kind !== 'operations' || payload.runtime_requires_llm !== false
    || payload.commerce_skill !== 'commerce-operations' || payload.commerce_activity !== 'check'
    || typeof payload.commerce_evidence_revision !== 'string' || !/^[a-f0-9]{40}$/.test(payload.commerce_evidence_revision)
    || payload.script_reservation_id != null || payload.script_managed
    || parsed.exit !== 1 || parsed.timedOut !== false || parsed.failureCode != null
    || parsed.logs_truncated || parsed.logs_unavailable || parsed.stderr !== '' || typeof parsed.stdout !== 'string'
    || Buffer.byteLength(parsed.stdout) >= SCRIPT_LIMITS.MAX_STDOUT_BYTES) return null;

  const text = parsed.stdout.replace(/\r?\n$/, '');
  let receipt;
  try { receipt = JSON.parse(text); } catch { return null; }
  if (!row.id || receipt?.task_id !== row.id || receipt.activity !== 'check'
    || receipt.status !== '业务阻断' || receipt.exit !== 1) return null;
  const fields = Object.keys(receipt).length;
  if (fields !== 4 && !(fields === 5 && validCheckBlockers(receipt.blockers))) return null;
  return JSON.stringify(receipt) === text.replace(/[ \t]/g, '') ? receipt : null;
}

export async function settleScriptRun(pool, row, parsed, { hostId, runId, reservationId = null }) {
  const onlyIfStatus = reservationId ? ['queued','in_progress'] : 'in_progress';
  const authority = reservationId ? {where:{sql:"payload->>'script_run_id'=$1 AND payload->>'script_reservation_id'=$2",params:[runId,reservationId]}} : {};
  const payload = row.payload ?? {};
  const env = payload.env ?? {};
  const stdout = redactFailureText(parsed.stdout, env);
  const stderr = redactFailureText(parsed.stderr, env);
  const receiptOptions={workflowId:payload.workflow_id,phoneSerial:payload.phone_serial,
    sourceRevision:payload.workflow_snapshot?.source_revision??payload.source_revision,env,
    rejectSuccess:parsed.exit!==0||parsed.timedOut===true,requireFailureIdentity:true};
  const receipts=[parsed.stdout,parsed.stderr].map(text=>extractWorkflowRunReceipt(text,runId,row.id,receiptOptions)).filter(Boolean);
  const workflowReceipt=receipts.find(receipt=>receipt.failure)||receipts[0];
  const runResult = workflowReceipt ? {business_receipt:workflowReceipt} : {};
  const prior = Array.isArray(payload.script_attempts) ? payload.script_attempts : [];
  const attemptNo = prior.length + 1;
  const artifacts = parsed.artifacts ?? [
    `${hostId}:~/brain-runs/${runId}.out`,
    `${hostId}:~/brain-runs/${runId}.err`,
    ...(Array.isArray(payload.artifact_paths) ? payload.artifact_paths.map((p) => `${hostId}:${p}`) : []),
  ];
  const script = {
    exit_code: parsed.exit, timed_out: parsed.timedOut, host: hostId, run_id: runId,
    attempts: attemptNo, stdout, stderr, artifacts,
    ...(reservationId?{logs_truncated:parsed.logs_truncated===true,logs_unavailable:parsed.logs_unavailable===true}:{}),
  };

  if (parsed.exit === 0 && !parsed.timedOut) {
    // 成功终态写 completed：hard 依赖门禁只放行 completed。
    const settled=await finalizeTask(pool, row.id, 'completed', { ...authority,mergeResult: { script }, onlyIfStatus });
    if(!settled.rowCount)return 'skipped';
    await finishRun({ runId, status: 'completed', exitCode: 0, artifacts, result:runResult }, { pool });
    await recordTaskEventSafe(pool, row.id, 'script_reaped', { run_id: runId, exit: 0 });
    return 'completed';
  }

  const blocked = reservationId === null && workflowReceipt?.status === '业务阻断' && blockedCommerceCheck(row, parsed);
  if (blocked && payload.script_run_id !== runId) return 'skipped';
  if (blocked?.blockers) {
    workflowReceipt.blockers = Object.fromEntries(Object.entries(blocked.blockers).map(([role, reasons]) =>
      [redactFailureText(role, env), reasons.map(reason => redactFailureText(reason, env))]));
  }
  const code = parsed.failureCode ?? (parsed.timedOut ? 'script_timeout' : `script_exit_${parsed.exit}`);
  await finishRun({
    runId,
    status: parsed.timedOut ? 'timeout' : 'failed',
    exitCode: parsed.exit,
    artifacts,
    error: code,
    result:runResult,
  }, { pool });
  const attempts = [...prior, {
    attempt: attemptNo, run_id: runId, exit_code: parsed.exit, timed_out: parsed.timedOut, error: code,
    stderr_tail: stderr.slice(-500), ended_at: new Date().toISOString(),
  }];

  const backoffMs = blocked ? null : getBackoffMs('script_exec', prior.length);
  if (backoffMs !== null) {
    const nextRunAt = new Date(Date.now() + backoffMs).toISOString();
    const requeued = await pool.query(
      `UPDATE tasks
          SET status = 'queued', claimed_by = NULL, claimed_at = NULL, updated_at = NOW(),
              payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb
        WHERE id = $1 AND (status = 'in_progress' OR ($3::text IS NOT NULL AND status = 'queued'))
          AND ($3::text IS NULL OR (payload->>'script_run_id'=$4 AND payload->>'script_reservation_id'=$3))
        RETURNING id`,
      [row.id, JSON.stringify({ script_attempts: attempts, next_run_at: nextRunAt, script_run_id: null }),reservationId,runId],
    );
    if (!requeued.rowCount) return 'skipped';
    await recordTaskEventSafe(pool, row.id, 'script_attempt_failed', {
      run_id: runId, exit: parsed.exit, timed_out: parsed.timedOut, will_retry: true, next_run_at: nextRunAt,
    });
    return 'retried';
  }

  const firstErrLine = blocked ? workflowReceipt.status : stderr.split('\n').map((l) => l.trim()).find(Boolean);
  if (blocked) authority.where = { sql: "payload->>'script_run_id'=$1 AND payload->>'script_reservation_id' IS NULL", params: [runId] };
  const settled=await finalizeTask(pool, row.id, 'failed', {
    ...authority,
    set: {
      completed_at: 'now',
      error_message: `${code}${firstErrLine ? `: ${firstErrLine}` : ''}`.slice(0, 500),
    },
    mergeResult: { script },
    mergePayload: { script_attempts: attempts, failure_class: 'script_failed' },
    onlyIfStatus,
  });
  if(!settled.rowCount)return 'skipped';
  await recordTaskEventSafe(pool, row.id, 'script_attempt_failed', {
    run_id: runId, exit: parsed.exit, timed_out: parsed.timedOut, will_retry: false,
  });
  return 'failed';
}
